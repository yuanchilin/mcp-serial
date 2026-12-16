// ============================================================================
//  MCP over Streamable HTTP 协议级集成测试（/mcp，真实 HTTP 往返）
//  覆盖：initialize → notifications/initialized → tools/list → tools/call，
//        会话 id 管理、未知会话 404、工具参数/错误、remote 受众私有端口隔离
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/server";
import { SerialMonitor } from "../build/serial-monitor.js";
import { PortRegistry } from "../build/port-registry.js";
import { startWebServer } from "../build/web-server.js";
import { createMCPServer } from "../build/index.js";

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
        m.written.push(data);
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

function lanIP() {
  for (const ifaces of Object.values(networkInterfaces() || {})) {
    for (const i of ifaces || []) {
      if (i.family === "IPv4" && !i.internal) return i.address;
    }
  }
  return "127.0.0.1";
}

async function setupServer({ privatePorts = [] } = {}) {
  const registry = new PortRegistry(4096, hardwareFreeFactory, {
    privacyFile: join(mkdtempSync(join(tmpdir(), "mcp-http-")), "private-ports.json"),
    privatePorts,
  });
  let server = null;
  const port = await new Promise((resolve) => {
    server = startWebServer(
      0,
      registry,
      false,
      (reg, version, opts) => createMCPServer(reg, version, opts),
      "test-version",
      (p) => resolve(p)
    );
  });
  const base = `http://127.0.0.1:${port}`;
  const remoteBase = `http://${lanIP()}:${port}`;
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return { registry, port, base, remoteBase, close };
}

/** 发送 JSON-RPC 消息；SSE 响应逐块读取，拿到对应 id 的响应即取消流 */
async function rpc(base, { sessionId, protocolVersion, payload }) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;

  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const sid = res.headers.get("mcp-session-id") || sessionId || null;
  const ct = res.headers.get("content-type") || "";

  if (!ct.includes("text/event-stream")) {
    const text = await res.text();
    let message = null;
    try { message = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    return { res, sessionId: sid, message, text };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let message = null;
  try {
    while (message === null) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const events = buf.split(/\r?\n\r?\n/);
      buf = events.pop() ?? "";
      for (const evt of events) {
        for (const line of evt.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          let m;
          try { m = JSON.parse(data); } catch { continue; }
          if (m && m.id === payload.id) message = m;
        }
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* 流已结束 */ }
  }
  return { res, sessionId: sid, message, text: buf };
}

/** 完成 initialize + initialized 握手，返回会话信息 */
async function openSession(base) {
  const init = await rpc(base, {
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "mcp-http-test", version: "1.0.0" },
      },
    },
  });
  assert.equal(init.res.status, 200, "initialize 应 200");
  assert.ok(init.message?.result, "initialize 应返回 result");
  assert.match(String(init.res.headers.get("mcp-session-id") || ""), /^[0-9a-f-]{16,}$/i, "应返回 mcp-session-id");
  const protocolVersion = init.message.result.protocolVersion || LATEST_PROTOCOL_VERSION;

  const notified = await rpc(base, {
    sessionId: init.sessionId,
    protocolVersion,
    payload: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.ok(
    notified.res.status === 202 || notified.res.status === 200,
    `initialized 通知应被接受（实际 ${notified.res.status}）`
  );
  return { sessionId: init.sessionId, protocolVersion, initResult: init.message.result };
}

/** tools/call 的聚合文本 */
function toolText(message) {
  const result = message?.result;
  assert.ok(result, `工具调用应返回 result，实际消息: ${JSON.stringify(message)}`);
  return (result.content || []).filter((c) => c && c.type === "text").map((c) => c.text).join("\n");
}

test("MCP HTTP 协议全链路：initialize → tools/list → tools/call（本地受众）", async () => {
  const { registry, base, port, close } = await setupServer({ privatePorts: ["COM14"] });
  try {
    await registry.open("COM14", 115200);
    await registry.open("COM3", 115200);
    registry.get("COM14").ingest(Buffer.from("secret14"));
    registry.get("COM3").ingest(Buffer.from("public3"));

    const { sessionId, protocolVersion, initResult } = await openSession(base);
    assert.equal(initResult.serverInfo?.name, "serial-terminal");

    // tools/list：应列出全部 11 个工具及输入 schema
    const list = await rpc(base, {
      sessionId, protocolVersion,
      payload: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    });
    assert.equal(list.res.status, 200);
    const tools = list.message?.result?.tools || [];
    const names = tools.map((t) => t.name);
    for (const n of [
      "list_ports", "serial_start", "serial_stop", "serial_read", "serial_send", "serial_write",
      "serial_xmodem_send", "serial_xmodem_receive", "serial_send_file", "serial_status", "serial_clear_buffer", "open_web_monitor",
    ]) {
      assert.ok(names.includes(n), `tools/list 应包含 ${n}`);
    }
    for (const t of tools) {
      assert.equal(typeof t.description, "string");
      assert.ok(t.inputSchema && t.inputSchema.type === "object", `${t.name} 应有 object inputSchema`);
    }

    // tools/call serial_status：本地看得到全部端口（含私有）
    const st = await rpc(base, {
      sessionId, protocolVersion,
      payload: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "serial_status", arguments: {} } },
    });
    const stText = toolText(st.message);
    assert.match(stText, /COM14/);
    assert.match(stText, /COM3/);

    // tools/call serial_read 指定私有端口
    const read14 = await rpc(base, {
      sessionId, protocolVersion,
      payload: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "serial_read", arguments: { port: "COM14" } } },
    });
    assert.equal(toolText(read14.message), "secret14");

    // 多路时省略 port：工具返回 isError + 候选列表
    const ambiguous = await rpc(base, {
      sessionId, protocolVersion,
      payload: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "serial_read", arguments: {} } },
    });
    assert.equal(ambiguous.message?.result?.isError, true);
    assert.match(toolText(ambiguous.message), /有 2 个串口已打开/);

    // 未知会话 id → 404（应用层校验，不泄漏内部错误）
    const unknown = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": "00000000-0000-0000-0000-000000000000",
        "MCP-Protocol-Version": protocolVersion,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
    });
    assert.equal(unknown.status, 404, "未知会话应 404");
    assert.ok(port > 0);
  } finally {
    await close();
  }
});

test("MCP HTTP 协议：remote 受众看不到/操作不了私有端口", async () => {
  const { registry, remoteBase, close } = await setupServer({ privatePorts: ["COM14"] });
  try {
    await registry.open("COM14", 115200);
    await registry.open("COM3", 115200);
    registry.get("COM14").ingest(Buffer.from("secret14"));
    registry.get("COM3").ingest(Buffer.from("public3"));

    const { sessionId, protocolVersion } = await openSession(remoteBase);

    // 状态只含 COM3，不暴露 COM14
    const st = await rpc(remoteBase, {
      sessionId, protocolVersion,
      payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "serial_status", arguments: {} } },
    });
    const stText = toolText(st.message);
    assert.match(stText, /COM3/);
    assert.ok(!stText.includes("COM14"), "远程状态不应暴露私有端口");

    // 远程读公开端口正常
    const read3 = await rpc(remoteBase, {
      sessionId, protocolVersion,
      payload: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "serial_read", arguments: { port: "COM3" } } },
    });
    assert.equal(toolText(read3.message), "public3");

    // 远程访问私有端口：按未打开处理，候选列表只有 COM3
    const readPrivate = await rpc(remoteBase, {
      sessionId, protocolVersion,
      payload: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "serial_read", arguments: { port: "COM14" } } },
    });
    assert.equal(readPrivate.message?.result?.isError, true);
    assert.match(toolText(readPrivate.message), /当前已打开：COM3/);

    // 远程不能打开私有端口
    const startPrivate = await rpc(remoteBase, {
      sessionId, protocolVersion,
      payload: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "serial_start", arguments: { port: "COM14" } } },
    });
    assert.equal(startPrivate.message?.result?.isError, true);
    assert.match(toolText(startPrivate.message), /不存在/);
  } finally {
    await close();
  }
});
