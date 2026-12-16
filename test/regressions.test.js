// ============================================================================
//  回归测试（从 feat/multi-serial-support 筛选移植并适配 master API）
//  覆盖：RingBuffer 按 UTF-8 字节计数/偏移/裁剪、splitCompleteUTF8 边界、
//        serial_send 写入失败、pruneStaleClients、/request-control 未注册 409、
//        /connect 无控制端放行、/send 无副作用与 413、SSE 同 clientId 重连/并发
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RingBuffer } from "../build/ring-buffer.js";
import { SerialMonitor, splitCompleteUTF8 } from "../build/serial-monitor.js";
import { PortRegistry } from "../build/port-registry.js";
import { startWebServer } from "../build/web-server.js";

/** 假串口写口：只记录写入了什么，不接触真实硬件 */
function fakePort(owner) {
  return {
    isOpen: true,
    written: owner.written,
    write(data, cb) {
      owner.written.push(typeof data === "string" ? data : data.toString("utf8"));
      if (typeof cb === "function") cb(null);
      return true;
    },
    close(cb) { if (typeof cb === "function") cb(null); },
    removeAllListeners() { /* noop */ },
  };
}

/** 免硬件工厂：真实 SerialMonitor，但 start/stop 不发真实串口操作 */
function hardwareFreeFactory(bufferMaxSize) {
  const m = new SerialMonitor(bufferMaxSize);
  m.written = [];
  m.start = async (port, baudRate) => {
    m.port = port;
    m.baudRate = baudRate;
    m.startedAt = new Date();
    m.serialPort = fakePort(m);
  };
  m.stop = async () => {
    m.serialPort = null;
    m.startedAt = null;
  };
  return m;
}

async function startTestServer() {
  // 隔离：临时隐私文件，绝不读写用户真实的 private-ports.json
  const registry = new PortRegistry(1024, hardwareFreeFactory, {
    privacyFile: join(mkdtempSync(join(tmpdir(), "mcp-reg-")), "private-ports.json"),
    privatePorts: [],
  });
  let actualPort = null;
  const server = startWebServer(0, registry, false, undefined, undefined, (p) => { actualPort = p; });
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${actualPort}`;
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return { registry, base, port: actualPort, close };
}

const postJson = (base, path, body) =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function openSSE(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => { res.resume(); resolve(req); });
    req.on("error", reject);
  });
}

// ---- RingBuffer：按 UTF-8 字节计数与偏移 ----

test("RingBuffer 按 UTF-8 字节计数（多字节字符）", () => {
  const rb = new RingBuffer(100);
  rb.append("你好");
  assert.equal(rb.totalBytes, 6, "你好 = 6 字节");
  rb.append("A");
  assert.equal(rb.totalBytes, 7);
  const stats = rb.getStats();
  assert.equal(stats.totalBytes, 7);
  assert.equal(stats.bufferMaxSize, 100);
});

test("RingBuffer getSince 按字节偏移读取（多字节字符 + 字符中间截断不产乱码）", () => {
  const rb = new RingBuffer(100);
  rb.append("你好世界"); // 12 字节
  const r0 = rb.getSince(0);
  assert.equal(r0.text, "你好世界");
  assert.equal(r0.newOffset, 12);

  assert.equal(rb.getSince(3).text, "好世界", "偏移 3 应跳过“你”");
  assert.equal(rb.getSince(6).text, "世界", "偏移 6 应跳过“你好”");

  // 偏移 4 落在“好”(E5 A5 BD)的中间：应跳到下一个完整字符，不产出 U+FFFD
  const mid = rb.getSince(4);
  assert.equal(mid.text, "世界", "字符中间截断应从下一个完整字符开始");
  assert.ok(!mid.text.includes("\uFFFD"), "不应出现替换符乱码");
});

test("RingBuffer 裁剪按字节计算，并同步调整 Agent 游标", () => {
  // ① 整块裁剪：容量 10，加 6+2+2+2=12 → 裁掉“你好”(6)
  const rb = new RingBuffer(10);
  rb.append("你好"); // 6
  rb.append("AB");   // 8
  rb.append("CD");   // 10
  rb.append("EF");   // 12 → 裁掉 6
  assert.equal(rb.totalBytes, 6);
  const r = rb.getSince(0);
  assert.equal(r.text, "ABCDEF");
  assert.equal(r.newOffset, 6);

  // ② 游标跨越被裁掉的块：容量 10，读游标在 5 字节处，随后裁剪 3 字节 → 游标应减 3
  const rb2 = new RingBuffer(10);
  rb2.append("你");  // 3
  rb2.append("AB");  // 5
  rb2.agentReadOffset = 5;
  rb2.append("世界"); // +6 = 11 → 裁掉“你”(3)
  assert.equal(rb2.totalBytes, 8);
  assert.equal(rb2.agentReadOffset, 2, "游标应从 5 调整到 2");
  const rest = rb2.getSince(rb2.agentReadOffset);
  assert.equal(rest.text, "世界", "游标指向的位置仍是原读取进度");
  assert.equal(rest.newOffset, 8);
});

test("RingBuffer 多块二分定位：跨块读取、块边界复用、字符中间截断与越界偏移", () => {
  const rb = new RingBuffer(1000);
  rb.append("foo");   // 0..3
  rb.append("你好");  // 3..9
  rb.append("bar");   // 9..12
  assert.equal(rb.totalBytes, 12);
  assert.equal(rb.getAll(), "foo你好bar");

  assert.equal(rb.getSince(0).text, "foo你好bar", "从头读取应拼接所有块");
  assert.equal(rb.getSince(0).newOffset, 12);
  assert.equal(rb.getSince(3).text, "你好bar", "正好从块边界开始");
  assert.equal(rb.getSince(6).text, "好bar", "块内字符边界");
  assert.equal(rb.getSince(4).text, "好bar", "偏移落在多字节字符中间应跳到下一完整字符");
  assert.equal(rb.getSince(9).text, "bar", "从最后一块边界开始");
  assert.equal(rb.getSince(12).text, "", "正好等于末尾偏移应返回空");
  const beyond = rb.getSince(999);
  assert.equal(beyond.text, "", "越界偏移返回空");
  assert.equal(beyond.newOffset, 12, "newOffset 始终为 totalBytes");
});

test("RingBuffer 高频单字节追加触发头部裁剪与 500 块压缩后仍能正确定位", () => {
  const rb = new RingBuffer(5);
  for (let i = 0; i < 600; i++) rb.append("x"); // 每追加一个即裁掉最老一个；head 越过 500 触发压缩
  assert.equal(rb.totalBytes, 5);
  assert.equal(rb.getAll(), "xxxxx");
  assert.equal(rb.getStats().chunkCount, 5);
  assert.equal(rb.getSince(0).text, "xxxxx");
  assert.equal(rb.getSince(3).text, "xx");
  assert.equal(rb.getSince(5).text, "");

  // 单块超过上限 → 整块被裁掉，缓冲区为空；之后继续写入仍正常
  rb.append("你好"); // 6 字节 > 上限 5
  assert.equal(rb.totalBytes, 0);
  assert.equal(rb.getSince(0).text, "");
  rb.append("ab");
  assert.equal(rb.totalBytes, 2);
  assert.equal(rb.getSince(0).text, "ab");
  assert.equal(rb.getSince(1).text, "b");

  // clear 后绝对偏移重置
  rb.clear();
  rb.append("ok");
  assert.equal(rb.totalBytes, 2);
  assert.equal(rb.getSince(0).text, "ok");
  assert.equal(rb.getSince(1).text, "k");
});

// ---- splitCompleteUTF8 ----

test("splitCompleteUTF8 跨 chunk 拼接多字节字符", () => {
  const r1 = splitCompleteUTF8(Buffer.from([0xe4, 0xbd])); // “你”的前 2 字节
  assert.equal(r1.complete.length, 0);
  assert.equal(r1.incomplete.length, 2);
  const merged = Buffer.concat([r1.incomplete, Buffer.from([0xa0, 0x41])]); // “你” + A
  const r2 = splitCompleteUTF8(merged);
  assert.equal(r2.complete.toString("utf-8"), "你A");
  assert.equal(r2.incomplete.length, 0);
});

test("splitCompleteUTF8 连续后续字节 >4 直接放行（防止无限挂起）", () => {
  const garbage = Buffer.from([0x80, 0x81, 0x82, 0x83, 0x84]);
  const r = splitCompleteUTF8(garbage);
  assert.equal(r.complete.length, 5, "超长非法序列不应无限暂存");
  assert.equal(r.incomplete.length, 0);
  // ≤4 字节仍暂存（可能只是被截断的起始字节）
  const small = splitCompleteUTF8(Buffer.from([0x80, 0x81]));
  assert.equal(small.complete.length, 0);
  assert.equal(small.incomplete.length, 2);
});

// ---- serial_send 写入失败 ----

test("serial_send 写入失败时 reject 且不泄漏，修复后再次 send 正常", async () => {
  const monitor = new SerialMonitor(1024);
  let writeCb = null;
  monitor.serialPort = {
    isOpen: true,
    write(_data, cb) { writeCb = cb; },
  };

  const sendPromise = monitor.send("AT", "\r\n", 1000);
  await new Promise((r) => setImmediate(r)); // send() 串行队列在微任务里才真正执行 write
  assert.ok(writeCb, "应已调用 write");
  // 异步回调里报错（旧实现会在此处抛未捕获异常且 Promise 永不 settle）
  writeCb(new Error("串口写入失败"));
  await assert.rejects(sendPromise, /串口写入失败/);

  // 换一个正常写口后再次 send 应不受影响
  monitor.serialPort = {
    isOpen: true,
    write(_data, cb) {
      cb();
      setTimeout(() => monitor.ingest(Buffer.from("OK\r\n")), 10);
    },
  };
  const result = await monitor.send("AT", "\r\n", 500, { responseMode: "line" });
  assert.match(result, /OK/);
});

// ---- pruneStaleClients ----

test("pruneStaleClients 清理过期的无连接注册 (http-agent)", () => {
  const monitor = new SerialMonitor(1024);
  monitor.registerClient("old-agent");
  monitor.registerClient("fresh-agent");
  monitor.sseClients.get("old-agent").lastSeen = Date.now() - 60 * 60 * 1000;
  monitor.pruneStaleClients(30 * 60 * 1000);
  assert.ok(!monitor.sseClients.has("old-agent"), "过期的 http-agent 应被清理");
  assert.ok(monitor.sseClients.has("fresh-agent"), "未过期的应保留");
});

// ---- HTTP 回归 ----

test("HTTP /request-control：未注册 clientId 返回 409（不再假成功/挂 10s 定时器）", async () => {
  const { registry, base, close } = await startTestServer();
  try {
    const monitor = await registry.open("COM3", 115200);
    // ctrl-1 经 /send 自动注册并成为控制端
    const send = await postJson(base, "/send", { port: "COM3", command: "x", clientId: "ctrl-1" });
    assert.equal(send.status, 200);
    assert.equal(monitor.controllerClientId, "ctrl-1");

    const nobody = await postJson(base, "/request-control", { port: "COM3", clientId: "nobody" });
    assert.equal(nobody.status, 409, "未注册 clientId 应 409");
    assert.match(await nobody.text(), /SSE/);
    // 服务必须仍然存活
    const status = await fetch(`${base}/status?port=COM3`);
    assert.equal(status.status, 200);

    // 已注册的非控制端可以正常申请；控制端批准后清除 10s 定时器并移交控制权
    monitor.registerClient("reg-1");
    const ok = await postJson(base, "/request-control", { port: "COM3", clientId: "reg-1" });
    assert.equal(ok.status, 200, "已注册 clientId 应可发起申请");
    const approve = await postJson(base, "/respond-control", { port: "COM3", clientId: "ctrl-1", requesterId: "reg-1", approve: true });
    assert.equal(approve.status, 200);
    assert.equal(monitor.controllerClientId, "reg-1", "批准后控制权应移交");
  } finally {
    await close();
  }
});

test("HTTP /connect：该路无控制端时放行，有控制端时非控制端 403", async () => {
  const { registry, base, close } = await startTestServer();
  try {
    await registry.open("COM3", 115200); // 已打开但还没有控制端
    const noCtrl = await postJson(base, "/connect", { port: "COM3", baudRate: 115200, clientId: "x" });
    assert.equal(noCtrl.status, 200, "无控制端时 /connect 不应 403");

    // 让 ctrl-1 成为控制端
    await postJson(base, "/send", { port: "COM3", command: "x", clientId: "ctrl-1" });
    const other = await postJson(base, "/connect", { port: "COM3", baudRate: 115200, clientId: "other" });
    assert.equal(other.status, 403, "有控制端时非控制端应 403");
    const mine = await postJson(base, "/connect", { port: "COM3", baudRate: 115200, clientId: "ctrl-1" });
    assert.equal(mine.status, 200, "控制端自己可重连");
  } finally {
    await close();
  }
});

test("HTTP /send：缺少 command 不注册客户端；超大请求体返回 413", async () => {
  const { registry, base, close } = await startTestServer();
  try {
    const monitor = await registry.open("COM3", 115200);
    const missing = await postJson(base, "/send", { port: "COM3", clientId: "ghost-2" });
    assert.equal(missing.status, 400);
    assert.equal(monitor.isRegistered("ghost-2"), false, "失败请求不应留下已注册客户端");
    assert.equal(monitor.controllerClientId, null, "失败请求不应抢走控制权");

    const big = await fetch(`${base}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify({ port: "COM3", command: "x".repeat(100 * 1024) }),
    });
    assert.equal(big.status, 413, "超过 64KB 请求体应 413");
    assert.equal(monitor.isRegistered("ghost-big"), false);
  } finally {
    await close();
  }
});

// ---- SSE 同 clientId 重连 / 并发 / 断开 ----

test("SSE 同 clientId 重连：旧连接 close 不误删新连接；并发连接只留一个条目", async () => {
  const { registry, base, close } = await startTestServer();
  try {
    const monitor = await registry.open("COM7", 115200);
    const clientId = "reconnect-1";

    const req1 = await openSSE(`${base}/events?clientId=${clientId}&port=COM7`);
    await wait(40);
    const first = monitor.sseClients.get(clientId);
    assert.ok(first, "连接后应注册");

    const req2 = await openSSE(`${base}/events?clientId=${clientId}&port=COM7`);
    await wait(40);
    assert.equal(monitor.sseClients.size, 1, "同 clientId 应只保留一个条目");
    const second = monitor.sseClients.get(clientId);
    assert.notEqual(second, first, "新连接应替换旧连接");

    req1.destroy();
    await wait(150);
    assert.equal(monitor.sseClients.get(clientId), second, "旧连接 close 不得误删新连接");

    req2.destroy();
    await wait(150);
    assert.ok(!monitor.sseClients.has(clientId), "连接断开后应移除注册");

    // 并发连接：快速连续建立同 clientId 连接，仍只保留一个条目
    const [reqA, reqB] = await Promise.all([
      openSSE(`${base}/events?clientId=concurrent-1&port=COM7`),
      openSSE(`${base}/events?clientId=concurrent-1&port=COM7`),
    ]);
    await wait(60);
    assert.equal(monitor.sseClients.size, 1, "并发连接不应重复注册");
    assert.ok(monitor.sseClients.has("concurrent-1"));
    reqA.destroy();
    reqB.destroy();
    await wait(150);
    assert.ok(!monitor.sseClients.has("concurrent-1"), "全部断开后应清理干净");
  } finally {
    await close();
  }
});
