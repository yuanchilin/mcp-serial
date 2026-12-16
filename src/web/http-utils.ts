import * as http from "http";
import type { PortRegistry, Audience } from "../port-registry.js";
import type { SerialMonitor } from "../serial-monitor.js";

// ============================================================================
// HTTP 层公共工具：错误类型 / 请求体读取 / 受众判定 / 会话寻址
// ============================================================================

/** 请求体上限：64KB，超限返回 413，防止内存耗尽 DoS */
const MAX_BODY_BYTES = 64 * 1024;

/** 文件分块上限：1MB（前端默认 16KB/块，这里仅作防御） */
const MAX_FILE_CHUNK_BYTES = 1024 * 1024;

/** 带 HTTP 状态码的错误，便于统一错误处理 */
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

/** 是否为本机（回环）来源 */
export function isLocal(req: http.IncomingMessage): boolean {
  const addr = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  return addr === "127.0.0.1" || addr === "::1" || addr === "localhost";
}

/** 客户端来源地址（去 IPv6 前缀） */
export function clientIp(req: http.IncomingMessage): string {
  return (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
}

/**
 * 受众判定：只有【回环来源】算本机（用户决策：局域网 IP 访问一律按远程处理，
 * 因此"仅本机可见"的开关请在本机用 http://127.0.0.1:PORT 打开）。
 */
export function audienceOf(req: http.IncomingMessage): Audience {
  return isLocal(req) ? "local" : "remote";
}

/** 对远程客户端，私有端口一律按"不存在"处理（404，不泄露存在性） */
export function notFoundInvisible(res: http.ServerResponse): void {
  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "Not Found" }));
}

/** 读取请求体原始文本，超过 MAX_BODY_BYTES 抛 HttpError(413) */
export function readBodyRaw(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let body = "";
    let aborted = false;
    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        reject(new HttpError(413, "请求体过大（上限 64KB）"));
        // 注意：不要在发送 413 前 destroy 套接字，否则响应无法送达
        return;
      }
      body += chunk.toString();
    });
    req.on("end", () => { if (!aborted) resolve(body); });
    req.on("error", (e) => { if (!aborted) reject(e); });
  });
}

/** 解析 JSON 请求体（复用读取上限）；解析失败抛 HttpError(400) */
export async function parseBody<T>(req: http.IncomingMessage): Promise<T> {
  const raw = await readBodyRaw(req);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, "无效的 JSON");
  }
}

/** 读取原始字节请求体（用于文件传输，二进制安全），超过 limit 抛 HttpError(413) */
export function readRawBytes(req: http.IncomingMessage, limit = MAX_FILE_CHUNK_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > limit) {
        aborted = true;
        reject(new HttpError(413, `请求体过大（上限 ${Math.round(limit / 1024)}KB）`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!aborted) resolve(Buffer.concat(chunks)); });
    req.on("error", (e) => { if (!aborted) reject(e); });
  });
}

/** 统一错误响应：HttpError 用其状态码，其余按 500 */
export function sendError(res: http.ServerResponse, err: unknown): void {
  const status = err instanceof HttpError ? err.status : 500;
  const message = err instanceof Error ? err.message : "失败";
  if (!res.headersSent) {
    res.writeHead(status, { "Content-Type": "application/json" });
  }
  res.end(JSON.stringify({ error: message }));
}

/**
 * HTTP 层统一的寻址：把 "端口" 解析成具体会话。
 * 失败时直接回 400 + 可读错误（内容与 MCP 工具侧完全一致），并返回 null。
 */
export function resolveSessionOrFail(
  registry: PortRegistry,
  port: unknown,
  res: http.ServerResponse,
  audience: Audience = "local"
): SerialMonitor | null {
  const wanted = typeof port === "string" ? port.trim() : "";
  // 远程访问私有端口：按"不存在"处理，不泄露任何信息（连错误文案都不给）
  if (audience === "remote" && wanted && registry.isPrivate(wanted)) {
    notFoundInvisible(res);
    return null;
  }
  const resolved = registry.resolve(wanted, audience);
  if (resolved.ok) return resolved.session;
  res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: resolved.error, openPorts: registry.openPortNames(audience) }));
  return null;
}

/** 校验是否为控制端 */
export function checkController(monitor: SerialMonitor, clientId: unknown): string | null {
  if (!clientId || typeof clientId !== "string") {
    return "缺少 clientId";
  }
  if (!monitor.isController(clientId)) {
    return "没有控制权限，当前为监视端";
  }
  return null; // OK
}

// ---- HTTP 处理函数 ----
