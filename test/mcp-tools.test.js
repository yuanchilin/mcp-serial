// ============================================================================
//  MCP 工具层测试（直接调用 createMCPServer 注册的工具处理器）
//  覆盖：工具注册齐全 / 多串口寻址矩阵 / 私有端口 remote 受众 /
//        serial_read 游标与 reset / serial_status 未读数 / serial_stop 语义 /
//        serial_send 五种响应模式与 options 对象 / serial_write / serial_send_file
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SerialMonitor } from "../build/serial-monitor.js";
import { PortRegistry } from "../build/port-registry.js";
import { createMCPServer } from "../build/index.js";
import { buildBlock, X } from "../build/xmodem.js";

/** 免硬件工厂：真实 SerialMonitor，但不做真实串口操作 */
function hardwareFreeFactory(bufferMaxSize) {
  const m = new SerialMonitor(bufferMaxSize);
  m.written = [];
  m.start = async (port, baudRate) => {
    m.port = port;
    m.baudRate = baudRate;
    m.startedAt = new Date();
    m.serialPort = {
      isOpen: true,
      write(data, cb) {
        m.written.push(typeof data === "string" ? data : Buffer.from(data));
        if (typeof cb === "function") cb(null);
        return true;
      },
      close(cb) { if (typeof cb === "function") cb(null); },
      removeAllListeners() { /* noop */ },
    };
  };
  m.stop = async () => {
    m.serialPort = null;
    m.startedAt = null;
  };
  return m;
}

function makeRegistry({ privatePorts = [] } = {}) {
  const registry = new PortRegistry(4096, hardwareFreeFactory, {
    privacyFile: join(mkdtempSync(join(tmpdir(), "mcp-tools-")), "private-ports.json"),
    privatePorts,
  });
  return { registry };
}

function makeServer(registry, audience = "local") {
  return createMCPServer(registry, "test-version", { audience });
}

/** 调用已注册的 MCP 工具处理器 */
async function call(server, name, args = {}) {
  const tool = server._registeredTools[name];
  assert.ok(tool, `工具 ${name} 应已注册`);
  const res = await tool.handler(args);
  return res;
}

function text(res) {
  return (res.content || []).filter((c) => c && c.type === "text").map((c) => c.text).join("\n");
}

/** 用可编程的假写口替换监视器的串口（用于 serial_send/serial_write 测试） */
function setFakeSerial(monitor, responder) {
  const written = [];
  monitor.serialPort = {
    isOpen: true,
    written,
    write(payload, cb) {
      written.push(payload);
      if (typeof cb === "function") cb(null);
      if (responder) setTimeout(() => responder(payload, monitor), 5);
      return true;
    },
  };
  return written;
}

// ---- 工具注册与 0 路寻址 ----

test("MCP 工具：注册齐全，0 路打开时数据工具都给出明确错误", async () => {
  const { registry } = makeRegistry();
  const server = makeServer(registry);

  const names = Object.keys(server._registeredTools);
  for (const n of [
    "list_ports", "serial_start", "serial_stop", "serial_read", "serial_send", "serial_write",
    "serial_xmodem_send", "serial_xmodem_receive", "serial_send_file", "serial_status", "serial_clear_buffer", "open_web_monitor",
  ]) {
    assert.ok(names.includes(n), `应注册工具 ${n}`);
  }

  for (const [name, args] of [
    ["serial_read", {}],
    ["serial_write", { data: "x" }],
    ["serial_send", { command: "AT" }],
    ["serial_send_file", { path: "x" }],
    ["serial_xmodem_send", { path: "x" }],
    ["serial_clear_buffer", {}],
  ]) {
    const r = await call(server, name, args);
    assert.equal(r.isError, true, `${name} 在 0 路时应报错`);
    assert.match(text(r), /没有已打开的串口/);
  }

  const st = await call(server, "serial_status", {});
  assert.match(text(st), /当前没有已打开的串口/);

  const stop = await call(server, "serial_stop", {});
  assert.equal(stop.isError, true);
  assert.match(text(stop), /请指定要关闭的 port/);
});

// ---- 多串口寻址 / 状态 / 关闭策略 ----

test("MCP 工具：多串口寻址矩阵、显式指定端口、状态摘要与关闭策略", async () => {
  const { registry } = makeRegistry();
  const server = makeServer(registry);

  // serial_start 打开 COM3（用工具本身走 registry.open），再直接注册表打开 COM5
  const started = await call(server, "serial_start", { port: "COM3", baudRate: 9600 });
  assert.ok(!started.isError);
  assert.match(text(started), /COM3/);
  await registry.open("COM5", 115200);

  const again = await call(server, "serial_start", { port: "COM3" });
  assert.ok(!again.isError);
  assert.match(text(again), /已在运行中/);
  assert.match(text(again), /波特率: 9600/);

  // 多路时省略 port：所有数据类工具报错并列出候选
  for (const [name, args] of [
    ["serial_read", {}],
    ["serial_write", { data: "x" }],
    ["serial_send", { command: "AT" }],
    ["serial_clear_buffer", {}],
  ]) {
    const r = await call(server, name, args);
    assert.equal(r.isError, true, `${name} 多路省略 port 应报错`);
    assert.match(text(r), /有 2 个串口已打开/);
    assert.match(text(r), /COM3/);
    assert.match(text(r), /COM5/);
  }

  // 指定不存在端口：报错并列出当前已打开端口
  const bad = await call(server, "serial_read", { port: "COM9" });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /串口 COM9 未打开/);
  assert.match(text(bad), /COM3/);
  assert.match(text(bad), /COM5/);

  // 显式指定端口各读各的
  const m3 = registry.get("COM3");
  const m5 = registry.get("COM5");
  m3.ingest(Buffer.from("from3"));
  m5.ingest(Buffer.from("from5"));
  assert.equal(text(await call(server, "serial_read", { port: "COM5" })), "from5");
  assert.equal(text(await call(server, "serial_read", { port: "COM3" })), "from3");

  // 写入只落到指定端口
  await call(server, "serial_write", { port: "COM3", data: "W" });
  assert.deepEqual(m3.written, ["W"]);
  assert.deepEqual(m5.written, []);

  // 状态：省略返回摘要；指定返回单口详情；不存在报错
  const summary = await call(server, "serial_status", {});
  assert.match(text(summary), /共 2 个串口已打开/);
  assert.match(text(summary), /COM3/);
  assert.match(text(summary), /COM5/);
  assert.match(text(await call(server, "serial_status", { port: "COM3" })), /串口状态 \[COM3\]/);
  const missing = await call(server, "serial_status", { port: "COM9" });
  assert.equal(missing.isError, true);
  assert.match(text(missing), /未在运行中/);

  // 关闭策略：必须给 port；单关一路不影响另一路；全关必须 all:true
  const noPort = await call(server, "serial_stop", {});
  assert.equal(noPort.isError, true);
  const stop1 = await call(server, "serial_stop", { port: "COM3" });
  assert.ok(!text(stop1).includes("❌"));
  assert.match(text(stop1), /COM3 已关闭/);
  assert.ok(!registry.get("COM3")?.isActive(), "COM3 应已关闭");
  assert.ok(registry.get("COM5")?.isActive(), "COM5 应继续运行");

  const stopAll = await call(server, "serial_stop", { all: true });
  assert.ok(!stopAll.isError);
  assert.match(text(stopAll), /COM5 已关闭/);
  assert.match(text(stopAll), /仍打开: 无/);
});

// ---- serial_read 游标 / reset / 清空 / 未读数 ----

test("MCP 工具：serial_read 增量游标、reset=true 读全部、清空缓冲与 Agent 未读统计", async () => {
  const { registry } = makeRegistry();
  const server = makeServer(registry);
  const monitor = await registry.open("COM3", 115200);

  monitor.ingest(Buffer.from("hello 你好")); // 6 + 6 = 12 字节
  assert.equal(text(await call(server, "serial_read", {})), "hello 你好");
  assert.equal(text(await call(server, "serial_read", {})), "(COM3 无新数据)", "读完后无新数据");

  monitor.ingest(Buffer.from("B"));
  assert.equal(text(await call(server, "serial_read", {})), "B", "增量读取只返回新数据");

  const all = await call(server, "serial_read", { reset: true });
  assert.equal(text(all), "hello 你好B", "reset=true 返回全部缓冲内容");
  assert.equal(text(await call(server, "serial_read", {})), "(COM3 无新数据)", "reset 后游标应指向末尾");

  // Agent 未读数按字节计
  monitor.ingest(Buffer.from("xyz"));
  assert.match(text(await call(server, "serial_status", {})), /Agent未读: 3 B/);
  await call(server, "serial_read", {});
  assert.match(text(await call(server, "serial_status", {})), /Agent未读: 0 B/);

  // 清空缓冲区
  const cleared = await call(server, "serial_clear_buffer", {});
  assert.ok(!cleared.isError);
  assert.match(text(cleared), /COM3 已清空/);
  assert.equal(monitor.buffer.getAll(), "");
  assert.equal(text(await call(server, "serial_read", {})), "(COM3 无新数据)");
});

// ---- serial_send 五种响应模式 ----

test("MCP 工具：serial_send 五种响应模式 + options 对象 + 空命令错误", async () => {
  const { registry } = makeRegistry();
  const server = makeServer(registry);
  await registry.open("COM3", 115200);
  const monitor = registry.get("COM3");

  // line：读到换行即结束
  let written = setFakeSerial(monitor, (_p, m) => m.ingest(Buffer.from("L1\r\nL2\r\n")));
  let r = await call(server, "serial_send", { port: "COM3", command: "cmd", timeout: 1000, responseMode: "line" });
  assert.equal(text(r), "L1\r\n");
  assert.deepEqual(written, ["cmd\n"]);

  // marker：读到结束标记即结束
  setFakeSerial(monitor, (_p, m) => m.ingest(Buffer.from("abcOKdef")));
  r = await call(server, "serial_send", { port: "COM3", command: "cmd", timeout: 1000, responseMode: "marker", endMarker: "OK" });
  assert.equal(text(r), "abcOK");

  // regex：读到正则匹配即结束
  setFakeSerial(monitor, (_p, m) => m.ingest(Buffer.from("xERRy")));
  r = await call(server, "serial_send", { port: "COM3", command: "cmd", timeout: 1000, responseMode: "regex", endMarker: "OK|ERR" });
  assert.equal(text(r), "xERR");

  // length：按 UTF-8 字节数截断
  setFakeSerial(monitor, (_p, m) => m.ingest(Buffer.from("你好")));
  r = await call(server, "serial_send", { port: "COM3", command: "cmd", timeout: 1000, responseMode: "length", expectedLength: 3 });
  assert.equal(text(r), "你", "length 模式按字节截断（3 字节 = 你）");

  // options 对象传参（顶层字段优先）
  written = setFakeSerial(monitor, (_p, m) => m.ingest(Buffer.from("aZZb")));
  r = await call(server, "serial_send", {
    port: "COM3", command: "opt", timeout: 1000,
    options: { responseMode: "marker", endMarker: "ZZ", lineEnding: "\r" },
  });
  assert.equal(text(r), "aZZ");
  assert.deepEqual(written, ["opt\r"]);

  // timeout 模式：静默窗口结束后返回已收到的内容
  const prevStable = process.env.SERIAL_RESPONSE_STABLE_MS;
  process.env.SERIAL_RESPONSE_STABLE_MS = "100";
  try {
    setFakeSerial(monitor, (_p, m) => m.ingest(Buffer.from("partial")));
    r = await call(server, "serial_send", { port: "COM3", command: "cmd", timeout: 1000, responseMode: "timeout" });
    assert.equal(text(r), "partial");
  } finally {
    if (prevStable === undefined) delete process.env.SERIAL_RESPONSE_STABLE_MS;
    else process.env.SERIAL_RESPONSE_STABLE_MS = prevStable;
  }

  // 非法正则：不崩溃，超时后返回已收到的文本
  setFakeSerial(monitor, (_p, m) => m.ingest(Buffer.from("abc")));
  r = await call(server, "serial_send", {
    port: "COM3", command: "cmd", timeout: 120, responseMode: "regex", endMarker: "[unclosed",
  });
  assert.equal(r.isError, undefined);
  assert.equal(text(r), "abc", "非法正则应回退到超时返回文本");

  // 空命令
  r = await call(server, "serial_send", { port: "COM3", command: "" });
  assert.equal(r.isError, true);
  assert.match(text(r), /命令不能为空/);
});

// ---- serial_write / serial_send_file / 错误路径 ----

test("MCP 工具：serial_write 原样写入与错误，serial_send_file 分块二进制安全", async () => {
  const { registry } = makeRegistry();
  const server = makeServer(registry);
  await registry.open("COM3", 115200);
  const monitor = registry.get("COM3");

  // serial_write：不追加行尾
  let written = setFakeSerial(monitor);
  let r = await call(server, "serial_write", { port: "COM3", data: "abc" });
  assert.ok(!r.isError);
  assert.match(text(r), /已写入 COM3/);
  assert.deepEqual(written, ["abc"]);

  r = await call(server, "serial_write", { port: "COM3", data: "" });
  assert.equal(r.isError, true);
  assert.match(text(r), /数据不能为空/);

  // 写入失败 → 错误信息
  monitor.serialPort = {
    isOpen: true,
    write(_d, cb) { cb(new Error("写失败")); },
  };
  r = await call(server, "serial_write", { port: "COM3", data: "x" });
  assert.equal(r.isError, true);
  assert.match(text(r), /写失败/);

  // serial_send_file：二进制安全、分块、进度
  const dir = mkdtempSync(join(tmpdir(), "mcp-tools-file-"));
  const filePath = join(dir, "fw.bin");
  const content = Buffer.from([0, 1, 2, 255, 254, 10, 65, 66]);
  writeFileSync(filePath, content);

  const chunks = [];
  monitor.serialPort = {
    isOpen: true,
    write(data, cb) {
      chunks.push(Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data)));
      if (typeof cb === "function") cb(null);
      return true;
    },
  };
  r = await call(server, "serial_send_file", { port: "COM3", path: filePath, chunkSize: 3, chunkDelayMs: 0, progressEvery: 3 });
  assert.ok(!r.isError, text(r));
  assert.deepEqual(Buffer.concat(chunks), content, "二进制内容应逐字节一致");
  assert.deepEqual(chunks.map((c) => c.length), [3, 3, 2], "应按 chunkSize=3 分块");
  assert.match(text(r), /已发送 8 字节/);
  assert.match(text(r), /进度: 3 → 6 → 8/);

  // 空路径 / 不存在的文件
  r = await call(server, "serial_send_file", { port: "COM3", path: "" });
  assert.equal(r.isError, true);
  assert.match(text(r), /path 不能为空/);
  r = await call(server, "serial_send_file", { port: "COM3", path: join(dir, "nope.bin") });
  assert.equal(r.isError, true);
  assert.match(text(r), /错误:/);

  // XMODEM：参数/文件错误路径
  r = await call(server, "serial_xmodem_send", { port: "COM3", path: "" });
  assert.equal(r.isError, true);
  assert.match(text(r), /path 不能为空/);
  r = await call(server, "serial_xmodem_send", { port: "COM3", path: join(dir, "nope.bin") });
  assert.equal(r.isError, true);
  assert.match(text(r), /错误:/);
});

test("MCP 工具：serial_xmodem_receive 接收设备数据并保存文件（含错误路径）", async () => {
  const { registry } = makeRegistry();
  const server = makeServer(registry);
  await registry.open("COM3", 115200);
  const monitor = registry.get("COM3");
  const dir = mkdtempSync(join(tmpdir(), "mcp-tax-"));
  const outPath = join(dir, "received.bin");

  // 假板子（发送端）：收到 'C' 或 ACK 后依次发送数据块 / EOT
  const data = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 5 + 3) & 0xff));
  const frames = [];
  const blocks = Math.ceil(data.length / 128);
  for (let i = 0; i < blocks; i++) {
    const payload = Buffer.alloc(128, 0x1a);
    data.copy(payload, 0, i * 128, Math.min((i + 1) * 128, data.length));
    frames.push(buildBlock(i + 1, payload, true));
  }
  frames.push(Buffer.from([X.EOT]));
  let started = false;
  let sentIdx = 0;
  const sendNext = () => {
    const f = frames[sentIdx];
    if (!f) return;
    sentIdx++;
    setTimeout(() => monitor.ingest(f), 2);
  };
  monitor.serialPort = {
    isOpen: true,
    write(chunk, cb) {
      if (typeof cb === "function") cb(null);
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      for (const b of buf) {
        if (!started && b === X.CRC_CHAR) { started = true; sendNext(); }
        else if (b === X.ACK) sendNext();
      }
      return true;
    },
  };

  let r = await call(server, "serial_xmodem_receive", { port: "COM3", path: outPath, timeoutMs: 300, handshakeMs: 1000 });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /XMODEM 接收完成/);
  assert.deepEqual(readFileSync(outPath), data, "保存的文件应与设备发送数据一致");

  // 空 path
  r = await call(server, "serial_xmodem_receive", { port: "COM3", path: "" });
  assert.equal(r.isError, true);
  assert.match(text(r), /path 不能为空/);

  // 设备不发言 → 握手超时失败（不写文件）
  monitor.serialPort = {
    isOpen: true,
    write(_d, cb) { if (typeof cb === "function") cb(null); return true; },
  };
  r = await call(server, "serial_xmodem_receive", { port: "COM3", path: join(dir, "never.bin"), timeoutMs: 100, handshakeMs: 150 });
  assert.equal(r.isError, true);
  assert.match(text(r), /XMODEM 接收失败/);
});

// ---- remote 受众看不到私有端口 ----

test("MCP 工具：remote 受众对私有端口不可见（列表/读取/启动/全关都隔离）", async () => {
  const { registry } = makeRegistry({ privatePorts: ["COM14"] });
  await registry.open("COM14", 115200);
  await registry.open("COM3", 115200);
  registry.get("COM14").ingest(Buffer.from("secret"));
  registry.get("COM3").ingest(Buffer.from("public"));

  const local = makeServer(registry, "local");
  const remote = makeServer(registry, "remote");

  // 本机看得到全部
  const ls = await call(local, "serial_status", {});
  assert.match(text(ls), /COM14/);
  assert.match(text(ls), /COM3/);
  assert.equal(text(await call(local, "serial_read", { port: "COM14" })), "secret");

  // 远程状态里没有 COM14
  const rs = await call(remote, "serial_status", {});
  assert.match(text(rs), /COM3/);
  assert.ok(!text(rs).includes("COM14"), "远程状态不应暴露私有端口");

  // 远程读公开端口正常；读私有端口按未打开处理，候选列表只有 COM3
  assert.equal(text(await call(remote, "serial_read", { port: "COM3" })), "public");
  const rr = await call(remote, "serial_read", { port: "COM14" });
  assert.equal(rr.isError, true);
  assert.match(text(rr), /当前已打开：COM3/);
  assert.ok(!text(rr).includes("COM14, COM3"), "候选列表不应包含私有端口");

  // 远程访问不存在的端口时的候选列表也不应出现 COM14
  const missing = await call(remote, "serial_read", { port: "COM5" });
  assert.equal(missing.isError, true);
  assert.match(text(missing), /当前已打开：COM3/);
  assert.ok(!text(missing).includes("COM14"));

  // 远程不能打开私有端口
  const rstart = await call(remote, "serial_start", { port: "COM14" });
  assert.equal(rstart.isError, true);
  assert.match(text(rstart), /不存在/);

  // 远程 all=true 只关闭自己可见的 COM3，COM14 不受影响
  const rstop = await call(remote, "serial_stop", { all: true });
  assert.ok(!rstop.isError);
  assert.match(text(rstop), /COM3 已关闭/);
  assert.ok(!text(rstop).includes("COM14"), "远程的全关不应涉及私有端口");
  assert.ok(!registry.get("COM3")?.isActive());
  assert.ok(registry.get("COM14")?.isActive(), "私有端口应仍在运行");
});
