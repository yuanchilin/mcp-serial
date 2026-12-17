// ============================================================================
//  PortWatcher：服务端统一监听串口列表 + /events/ports SSE 推送（无需硬件）
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PortWatcher } from "../build/port-watcher.js";

function fakeRes() {
  const chunks = [];
  return {
    status: 0,
    ended: false,
    chunks,
    writeHead(s) { this.status = s; },
    write(s) { chunks.push(String(s)); return true; },
    end() { this.ended = true; },
    text() { return chunks.join(""); },
  };
}

const fakeRegistry = {
  privatePorts: new Set(["COM5"]),
  visible(path, audience) { return audience === "local" || !this.privatePorts.has(path); },
  get(path) {
    if (path !== "COM3") return undefined;
    return { isActive: () => true, getStatus: () => ({ baudRate: 115200 }) };
  },
};

const waitFor = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
};

test("PortWatcher：扫描结果按受众过滤（私有端口对远程隐藏），并标注 open/baudRate", async () => {
  let devices = [
    { path: "COM3", manufacturer: "FTDI" },
    { path: "COM5", manufacturer: "FTDI" },
  ];
  const watcher = new PortWatcher(fakeRegistry, { intervalMs: 100, lister: async () => devices });
  try {
    const local = await watcher.getPorts("local");
    const remote = await watcher.getPorts("remote");
    assert.deepEqual(local.map((p) => p.path).sort(), ["COM3", "COM5"]);
    assert.deepEqual(remote.map((p) => p.path), ["COM3"], "远程不应看到私有端口");
    const c3 = local.find((p) => p.path === "COM3");
    assert.equal(c3.open, true);
    assert.equal(c3.baudRate, 115200);
  } finally {
    watcher.stop();
  }
});

test("PortWatcher：SSE 先推完整列表，变化时自动推送；远程不泄露私有端口", async () => {
  let devices = [{ path: "COM3", manufacturer: "FTDI" }];
  const watcher = new PortWatcher(fakeRegistry, { intervalMs: 100, lister: async () => devices });
  watcher.start();
  try {
    const req = new EventEmitter();
    const res = fakeRes();
    await watcher.subscribe(req, res, "remote");
    assert.equal(res.status, 200);
    assert.match(res.text(), /event: ports/);
    assert.match(res.text(), /COM3/);

    // 新插上一个私有端口 COM5：服务端扫描到变化会广播，但远程看到的列表仍只有 COM3
    const frameCount = () => res.text().split("event: ports").length - 1;
    devices = [...devices, { path: "COM5", manufacturer: "FTDI" }];
    assert.ok(await waitFor(() => frameCount() >= 2), "列表变化应触发推送");
    assert.equal(res.text().includes("COM5"), false, "远程订阅者的任何推送里都不应出现私有端口");
    // 再插上一个公开端口 COM7：远程应收到推送
    devices = [...devices, { path: "COM7", manufacturer: "CH340" }];
    assert.ok(await waitFor(() => res.text().includes("COM7")), "列表变化应经 SSE 推送给订阅者");
    assert.equal(res.text().includes("COM5"), false, "远程订阅者的任何推送里都不应出现私有端口");

    watcher.notify();
    watcher.stop();
    assert.equal(res.ended, true, "stop() 应结束 SSE 连接");
    const req2 = new EventEmitter();
    const res2 = fakeRes();
    await watcher.subscribe(req2, res2, "local");
    assert.equal(res2.status, 503, "已停止的 watcher 不应再接受订阅");
  } finally {
    watcher.stop();
  }
});
