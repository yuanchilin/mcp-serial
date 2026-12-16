import * as http from "http";
import { randomUUID } from "node:crypto";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { McpServer } from "@modelcontextprotocol/server";
import type { PortRegistry, Audience } from "../port-registry.js";

// ============================================================================
// MCP over Streamable HTTP（SDK v2）
// ============================================================================

export type MCPServerFactory = (registry: PortRegistry, version: string, opts: { audience: Audience }) => McpServer;

/** MCP Streamable HTTP 会话表：sessionId → transport（v2 已无 legacy SSE 传输） */
const httpTransports = new Map<string, NodeStreamableHTTPServerTransport>();

// ============================================================================
// MCP over Streamable HTTP — 处理函数（SDK v2）
// ============================================================================

/**
 * /mcp — MCP Streamable HTTP 端点。
 * 有状态模式：首个请求（POST initialize）新建 transport + server 实例，
 * 服务端在响应头回 `mcp-session-id`，后续 GET（收流）/ POST（发消息）/ DELETE（结束）凭该 id 复用。
 */
export async function handleMCPHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  factory?: MCPServerFactory,
  version?: string,
  audience: Audience = "local"
): Promise<void> {
  if (!factory) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("MCP over HTTP not available");
    return;
  }

  const rawHeader = req.headers["mcp-session-id"];
  const sessionId = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

  // ① 已有会话：复用同一个 transport（GET 收流 / POST 发消息 / DELETE 结束）
  if (sessionId) {
    const existing = httpTransports.get(sessionId);
    if (!existing) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "未知会话：mcp-session-id 无效或已过期，请重新 initialize" }));
      return;
    }
    await existing.handleRequest(req, res);
    return;
  }

  // ② 无会话：只有 POST（首次 initialize）可以开新会话
  if (req.method !== "POST") {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "缺少 mcp-session-id：新会话请用 POST 发送 initialize" }));
    return;
  }

  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  const server = factory(registry, version || "0.0.0", { audience });

  transport.onclose = () => {
    const sid = transport.sessionId;
    if (sid) httpTransports.delete(sid);
    server.close().catch(() => {});
  };

  await server.connect(transport);
  await transport.handleRequest(req, res);

  // sessionId 在 initialize 处理过程中生成，响应发出后即可登记
  const sid = transport.sessionId;
  if (sid) httpTransports.set(sid, transport);
}
