// ============================================================================
//  串口数据聚合（SSE/WS 合并推送）+ serial_send 事件驱动（无轮询）
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import { SerialMonitor } from "../build/serial-monitor.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 最小 SSE 响应桩：记录 write 的内容 */
function fakeRes() {
  const writes = [];
  return {
    writes,
    write(s) { writes.push(String(s)); return true; },
    end() {},
    on() {},
  };
}

/** 最小 WebSocket 桩 */
function fakeWs() {
  const sent = [];
  return {
    sent,
    send(d) { sent.push(Buffer.from(d)); },
    on() {},
  };
}

function setup() {
  const monitor = new SerialMonitor(64 * 1024);
  const res = fakeRes();
  const ws = fakeWs();
  monitor.addClient("c1", res, "page", "127.0.0.1");
  monitor.addWSClient(ws, "ws");
  return { monitor, res, ws };
}

/** 从 SSE write 记录里取出所有 data 事件文本 */
function sseDataTexts(writes) {
  return writes
    .filter((w) => w.startsWith("data: "))
    .map((w) => JSON.parse(w.slice("data: ".length).trim()).text);
}

test("广播聚合：16ms 窗口内连续小包合并成一次 SSE/WS 推送", async () => {
  const { monitor, res, ws } = setup();
  monitor.ingest(Buffer.from("A"));
  monitor.ingest(Buffer.from("B"));
  monitor.ingest(Buffer.from("中文"));

  // 窗口内不应立刻推送
  assert.equal(ws.sent.length, 0, "聚合窗口内不应立刻发 WS");
  assert.equal(res.writes.length, 0, "聚合窗口内不应立刻发 SSE");

  await wait(60);
  assert.equal(ws.sent.length, 1, "三次小包应合并为一次 WS 推送");
  assert.equal(ws.sent[0].toString("utf-8"), "AB中文", "聚合内容与顺序应保持一致");
  assert.equal(ws.sent[0].length, Buffer.byteLength("AB中文"), "多字节 UTF-8 应按原始字节发送");

  const texts = sseDataTexts(res.writes);
  assert.equal(texts.length, 1, "三次小包应合并为一次 SSE 事件");
  assert.equal(texts[0], "AB中文");

  // 缓冲区仍按到达顺序立即追加（不等待广播窗口）
  assert.equal(monitor.buffer.getAll(), "AB中文");
});

test("广播聚合：单次数据达到 4KB 阈值时立即 flush，不等待窗口", () => {
  const { monitor, res, ws } = setup();
  const big = Buffer.alloc(5000, 0x41);
  monitor.ingest(big);
  assert.equal(ws.sent.length, 1, "大块数据应立即推送");
  assert.equal(ws.sent[0].length, 5000);
  assert.equal(sseDataTexts(res.writes)[0].length, 5000);
});

test("广播聚合：状态/控制等事件前先 flush 聚合数据，保持先后顺序", () => {
  const { monitor, res } = setup();
  monitor.ingest(Buffer.from("DATA"));
  assert.equal(res.writes.length, 0);
  monitor.broadcastStatus();
  // 先数据、后状态事件
  assert.ok(res.writes.length >= 2, "应有数据事件和状态事件");
  assert.ok(res.writes[0].startsWith("data: ") && res.writes[0].includes("DATA"), "数据应先于状态发出");
  assert.match(res.writes[1], /^event: status/);
});

test("serial_send 事件驱动：line 模式收到数据立即结束（不依赖轮询）", async () => {
  const monitor = new SerialMonitor(1024);
  let writeCb = null;
  monitor.serialPort = { isOpen: true, write(_d, cb) { writeCb = cb; } };

  const p = monitor.send("AT", "\r\n", 5000, { responseMode: "line" });
  await new Promise((r) => setImmediate(r));
  writeCb();
  await wait(10);

  const t0 = Date.now();
  monitor.ingest(Buffer.from("OK\r\n"));
  const result = await p;
  const elapsed = Date.now() - t0;

  assert.equal(result, "OK\r\n");
  assert.ok(elapsed < 100, `收到完整行应立即返回（实测 ${elapsed}ms）`);
  assert.equal(monitor.dataWaiters.size, 0, "结束后应取消数据订阅");
});

test("serial_send 事件驱动：timeout 模式每次新数据重置静默窗口，静默满后返回", async () => {
  const prev = process.env.SERIAL_RESPONSE_STABLE_MS;
  process.env.SERIAL_RESPONSE_STABLE_MS = "120";
  try {
    const monitor = new SerialMonitor(1024);
    let writeCb = null;
    monitor.serialPort = { isOpen: true, write(_d, cb) { writeCb = cb; } };

    const p = monitor.send("AT", "\r\n", 2000);
    await new Promise((r) => setImmediate(r));
    writeCb();

    await wait(30);
    monitor.ingest(Buffer.from("chunk1"));
    await wait(60);
    monitor.ingest(Buffer.from("chunk2")); // 应重置静默窗口

    const result = await p;
    assert.equal(result, "chunk1chunk2", "应等到静默窗口结束并包含全部响应");
    assert.equal(monitor.dataWaiters.size, 0);
  } finally {
    if (prev === undefined) delete process.env.SERIAL_RESPONSE_STABLE_MS;
    else process.env.SERIAL_RESPONSE_STABLE_MS = prev;
  }
});

test("慢客户端背压：WS / SSE 客户端积压超限被断开，其他客户端照常收到数据", async () => {
  const monitor = new SerialMonitor(64 * 1024);

  const healthyRes = fakeRes();
  const slowRes = fakeRes();
  slowRes.writableLength = 5 * 1024 * 1024; // 超过 4MB 背压上限
  let slowDestroyed = false;
  slowRes.destroy = () => { slowDestroyed = true; };

  const healthyWs = fakeWs();
  const slowWs = fakeWs();
  slowWs.bufferedAmount = 5 * 1024 * 1024;
  let slowTerminated = false;
  slowWs.terminate = () => { slowTerminated = true; };

  monitor.addClient("healthy", healthyRes, "page", "127.0.0.1");
  monitor.addClient("slow", slowRes, "page", "127.0.0.1");
  monitor.addWSClient(healthyWs, "ws");
  monitor.addWSClient(slowWs, "ws-slow");

  monitor.ingest(Buffer.from("hello"));
  await wait(60);

  // 正常客户端照常收到
  assert.equal(healthyWs.sent.length, 1);
  assert.equal(healthyWs.sent[0].toString("utf-8"), "hello");
  assert.equal(sseDataTexts(healthyRes.writes)[0], "hello");
  assert.ok(monitor.sseClients.has("healthy"));
  assert.ok([...monitor.wsClients].some((c) => c.ws === healthyWs));

  // 慢客户端被断开、未写入
  assert.equal(slowWs.sent.length, 0, "积压超限的 WS 不应再写入");
  assert.equal(slowTerminated, true, "应终止慢 WS 连接");
  assert.ok(![...monitor.wsClients].some((c) => c.ws === slowWs), "慢 WS 应从客户端集合移除");
  assert.equal(slowRes.writes.length, 0, "积压超限的 SSE 不应再写入");
  assert.equal(slowDestroyed, true, "应销毁慢 SSE 连接");
  assert.ok(!monitor.sseClients.has("slow"), "慢 SSE 应从客户端表移除");
});

test("慢客户端背压：回放历史前发现 WS 积压超限也直接断开", () => {
  const monitor = new SerialMonitor(64 * 1024);
  monitor.buffer.append("history-data");
  const slowWs = fakeWs();
  slowWs.bufferedAmount = 5 * 1024 * 1024;
  let terminated = false;
  slowWs.terminate = () => { terminated = true; };

  monitor.addWSClient(slowWs, "ws-slow", undefined, undefined, { replay: true });
  assert.equal(slowWs.sent.length, 0, "积压超限时不应发送历史数据");
  assert.equal(terminated, true, "应终止慢 WS 连接");
  assert.equal(monitor.wsClients.size, 0, "慢 WS 应从客户端集合移除");
});

test("serial_send 事件驱动：timeout 模式始终无数据时按静默窗口返回（无响应）", async () => {
  const prev = process.env.SERIAL_RESPONSE_STABLE_MS;
  process.env.SERIAL_RESPONSE_STABLE_MS = "100";
  try {
    const monitor = new SerialMonitor(1024);
    monitor.serialPort = {
      isOpen: true,
      write(_d, cb) { cb(); },
    };
    await assert.doesNotReject(async () => {
      const r = await monitor.send("AT", "\r\n", 2000);
      assert.equal(r, "(无响应)");
    });
    assert.equal(monitor.dataWaiters.size, 0);
  } finally {
    if (prev === undefined) delete process.env.SERIAL_RESPONSE_STABLE_MS;
    else process.env.SERIAL_RESPONSE_STABLE_MS = prev;
  }
});
