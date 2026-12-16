// ============================================================================
//  HTTP /xmodem-receive 集成测试（免硬件：假板子作为 XMODEM 发送端）
//  覆盖：控制器接收并拿回原始字节 + X-Xmodem-* 元数据、非控制端 403、握手超时 502
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SerialMonitor } from "../build/serial-monitor.js";
import { PortRegistry } from "../build/port-registry.js";
import { startWebServer } from "../build/web-server.js";
import { buildBlock, X } from "../build/xmodem.js";

function hardwareFreeFactory(bufferMaxSize) {
  const m = new SerialMonitor(bufferMaxSize);
  m.start = async (port, baudRate) => {
    m.port = port;
    m.baudRate = baudRate;
    m.startedAt = new Date();
    m.serialPort = {
      isOpen: true,
      write(_d, cb) { if (typeof cb === "function") cb(null); return true; },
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

async function setupServer() {
  const registry = new PortRegistry(64 * 1024, hardwareFreeFactory, {
    privacyFile: join(mkdtempSync(join(tmpdir(), "xrx-http-")), "private-ports.json"),
    privatePorts: [],
  });
  let server = null;
  const port = await new Promise((resolve) => {
    server = startWebServer(0, registry, false, undefined, undefined, (p) => resolve(p));
  });
  const base = `http://127.0.0.1:${port}`;
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return { registry, base, close };
}

/** 假板子（XMODEM 发送端）：收到 'C' 握手后开始发块，每收到 ACK 发下一帧，最后发 EOT */
function attachBoard(monitor, data) {
  const frames = [];
  const blocks = Math.max(1, Math.ceil(data.length / 128));
  for (let i = 0; i < blocks; i++) {
    const payload = Buffer.alloc(128, 0x1a);
    data.copy(payload, 0, i * 128, Math.min((i + 1) * 128, data.length));
    frames.push(buildBlock(i + 1, payload, true));
  }
  frames.push(Buffer.from([X.EOT]));
  const written = [];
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
        written.push(b);
        if (!started && b === X.CRC_CHAR) {
          started = true;
          sendNext();
        } else if (b === X.ACK) {
          sendNext();
        }
      }
      return true;
    },
    close(cb) { if (typeof cb === "function") cb(null); },
    removeAllListeners() { /* noop */ },
  };
  return { written, frames };
}

test("HTTP /xmodem-receive：控制器接收并返回原始字节与元数据；非控制端 403；握手超时 502", async () => {
  const { registry, base, close } = await setupServer();
  try {
    await registry.open("COM3", 115200);
    const monitor = registry.get("COM3");

    // 先让 ctrl 成为控制端
    const init = await fetch(`${base}/send`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ port: "COM3", command: "init", clientId: "ctrl" }),
    });
    assert.equal(init.status, 200);
    assert.equal(monitor.controllerClientId, "ctrl");

    // 非控制端被拒
    const denied = await fetch(`${base}/xmodem-receive?port=COM3&clientId=other`, { method: "POST" });
    assert.equal(denied.status, 403, "非控制端应 403");
    assert.match(await denied.text(), /控制/);

    // 正常接收两块（260 字节 → 128+128+4，共 3 块）
    const data = Buffer.from(Array.from({ length: 260 }, (_, i) => (i * 3 + 7) & 0xff));
    assert.notEqual(data[data.length - 1], 0x1a, "样本末字节不应是补位字节，避免被 trim");
    const board = attachBoard(monitor, data);

    const res = await fetch(`${base}/xmodem-receive?port=COM3&clientId=ctrl&mode=crc&timeoutMs=300&handshakeMs=1000`, {
      method: "POST",
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/octet-stream");
    const body = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(body, data, "返回字节应与原文件逐字节一致（补位已去掉）");
    assert.equal(res.headers.get("x-xmodem-bytes"), String(data.length));
    assert.equal(res.headers.get("x-xmodem-blocks"), "3");
    assert.equal(res.headers.get("x-xmodem-retries"), "0");
    assert.equal(res.headers.get("x-xmodem-crc"), "1");
    assert.ok(board.written.includes(X.ACK), "接收端应回过 ACK");

    // 设备不发言 → 握手超时 502 JSON
    monitor.serialPort = {
      isOpen: true,
      write(_d, cb) { if (typeof cb === "function") cb(null); return true; },
      close(cb) { if (typeof cb === "function") cb(null); },
      removeAllListeners() { /* noop */ },
    };
    const fail = await fetch(`${base}/xmodem-receive?port=COM3&clientId=ctrl&timeoutMs=100&handshakeMs=150`, {
      method: "POST",
    });
    assert.equal(fail.status, 502);
    const j = await fail.json();
    assert.equal(j.ok, false);
    assert.match(j.error, /握手超时/);
  } finally {
    await close();
  }
});
