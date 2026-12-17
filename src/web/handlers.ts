import * as http from "http";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SerialPort } from "serialport";
import type { PortRegistry, Audience } from "../port-registry.js";
import { annotatePorts, type PortWatcher } from "../port-watcher.js";
import type { XmodemMode } from "../xmodem.js";
import type { SendRequestBody, ConnectRequestBody } from "../types.js";
import {
  HttpError, parseBody, readBodyRaw, readRawBytes, sendError,
  resolveSessionOrFail, checkController, notFoundInvisible,
} from "./http-utils.js";

// ============================================================================
// HTTP 路由处理函数（REST/SSE/控制权/文件传输/XMODEM）
// ============================================================================

// ============================================================================
// 控制权申请管理
// ============================================================================

/** 待处理的控制权申请: Map<"port:clientId", timeoutId>（按端口隔离，多路互不顶掉） */
const pendingRequests = new Map<string, ReturnType<typeof setTimeout>>();

/** 控制权申请的 key：把端口纳入，避免 A 口的申请被 B 口的响应清掉 */
function pendingKey(port: string, clientId: string): string {
  return `${port}:${clientId}`;
}

/** GET /status — 指定端口返回详情；省略时"恰好一路"仍返回扁平结构（兼容旧 UI），否则返回多路摘要 */
export function handleStatus(res: http.ServerResponse, registry: PortRegistry, url: URL, audience: Audience): void {
  const wanted = (url.searchParams.get("port") || "").trim();
  if (wanted) {
    if (audience === "remote" && registry.isPrivate(wanted)) {
      notFoundInvisible(res);
      return;
    }
    const session = registry.get(wanted, audience);
    if (!session || !session.isActive()) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: `串口 ${wanted} 未在运行中`, openPorts: registry.openPortNames(audience) }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ...session.getStatus(),
      openPorts: registry.openPortNames(audience),
      audience,
      private: registry.isPrivate(session.port),
    }));
    return;
  }

  const sessions = registry.openSessions(audience);
  if (sessions.length === 1) {
    // 向后兼容：单路时保持旧的扁平结构（旧 UI 直接读 connected/port/baudRate…）
    const s = sessions[0];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ...s.getStatus(),
      openPorts: registry.openPortNames(audience),
      audience,
      private: registry.isPrivate(s.port),
    }));
    return;
  }

  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    connected: false,
    multi: sessions.length > 1,
    openPorts: registry.openPortNames(audience),
    audience,
    // 每路附带 private 标记（远程只会拿到可见端口，故不泄露）
    ports: sessions.map((s) => ({ ...s.getStatus(), private: registry.isPrivate(s.port) })),
  }));
}

/** GET /ports */
export async function handleGetPorts(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  audience: Audience,
  watcher?: PortWatcher
): Promise<void> {
  try {
    // 统一走服务端 PortWatcher 的扫描缓存；无 watcher 时（直接调用/测试）退回即时枚举
    const annotated = watcher
      ? await watcher.getPorts(audience)
      : annotatePorts(await SerialPort.list(), registry, audience);
    res.writeHead(200, { "Content-Type": "application/json" });
    // 保持"裸数组"结构（旧 UI 直接 forEach）；open/baudRate 是纯增量字段
    res.end(JSON.stringify(annotated));
  } catch (err) {
    sendError(res, err);
  }
}

/** GET /vendor/* — 本地 xterm 资源（离线可用；缺失时前端自动回退 CDN） */
export function handleVendorAsset(res: http.ServerResponse, name: string): void {
  // 白名单：只允许这两个文件，避免变成任意文件读取
  const Targets: Record<string, { mime: string; paths: string[] }> = {
    "xterm.js": { mime: "application/javascript; charset=utf-8", paths: ["lib/xterm.js"] },
    "xterm.css": { mime: "text/css; charset=utf-8", paths: ["css/xterm.css"] },
  };
  const target = Targets[name];
  if (!target) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }
  // 本文件位于 src/web/（构建后 build/web/），资源在项目/构建根目录下，需上两级
  const Root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  // 优先取构建产物 build/vendor/，其次取 node_modules 里的 @xterm/xterm（开发态）
  const Candidates = [
    join(Root, "build", "vendor", name),
    ...target.paths.map((p) => join(Root, "node_modules", "@xterm", "xterm", p)),
  ];
  for (const File of Candidates) {
    if (!existsSync(File)) continue;
    try {
      const Data = readFileSync(File);
      res.writeHead(200, {
        "Content-Type": target.mime,
        "Content-Length": Data.length,
        "Cache-Control": "public, max-age=86400",
      });
      res.end(Data);
      return;
    } catch {
      /* 继续尝试下一个候选路径 */
    }
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("xterm asset not found");
}

/** POST /xmodem-send — 用 XMODEM 把请求体（原始字节）发给设备；仅控制端可用，同一端口串行 */
export async function handleXmodemSend(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  url: URL,
  audience: Audience
): Promise<void> {
  try {
    const clientId = url.searchParams.get("clientId") || "";
    const session = resolveSessionOrFail(registry, url.searchParams.get("port"), res, audience);
    if (!session) return;
    const permErr = checkController(session, clientId);
    if (permErr) throw new HttpError(403, permErr);
    if (session.isXferActive()) throw new HttpError(409, `串口 ${session.port} 正在 XMODEM 传输中`);

    const modeRaw = (url.searchParams.get("mode") || "auto").toLowerCase();
    const mode = (["auto", "crc", "checksum", "1k"].includes(modeRaw) ? modeRaw : "auto") as XmodemMode;
    const num = (key: string, def: number, min: number, max: number): number => {
      const raw = url.searchParams.get(key);
      if (raw === null || raw === "") return def;
      const v = Number(raw);
      // 0 是合法值：对 retries/handshakeMs 表示"不限次数 / 一直等"
      return Number.isFinite(v) && v >= min && v <= max ? v : def;
    };
    const label = url.searchParams.get("label") || "";

    // 整份文件一次收下：引擎要知道总长才能算块数/进度与末块补位
    const data = await readRawBytes(req, 16 * 1024 * 1024);
    if (data.length === 0) throw new HttpError(400, "空请求体");
    session.touchClient(clientId);
    const result = await session.xmodemSend(data, {
      mode,
      label,
      timeoutMs: num("timeoutMs", 3000, 100, 60000),
      handshakeTimeoutMs: num("handshakeMs", 10000, 0, 3600000),   // 0 = 一直等
      maxRetries: num("retries", 10, 0, 100000),                   // 0 = 不限次数
      padByte: num("pad", 0x1a, 0, 255),
      gapMs: num("gapMs", 0, 0, 5000),                             // 帧间间隔（见 xmodem.ts gapMs）
    });
    res.writeHead(result.ok ? 200 : 502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...result, port: session.port, label }));
  } catch (err) {
    sendError(res, err);
  }
}

/** POST /xmodem-cancel — 取消该端口正在进行的 XMODEM 传输 */
export async function handleXmodemCancel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  audience: Audience
): Promise<void> {
  try {
    const body = await parseBody<{ port?: string; clientId?: string }>(req);
    const session = resolveSessionOrFail(registry, body.port, res, audience);
    if (!session) return;
    const permErr = checkController(session, body.clientId);
    if (permErr) throw new HttpError(403, permErr);
    const cancelled = session.cancelXfer();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, cancelled, port: session.port }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * POST /xmodem-receive?clientId=&port=&mode=crc|checksum[&timeoutMs=&handshakeMs=&retries=&pad=&trimPad=0&label=]
 * 用 XMODEM 从设备接收文件（接收方向）。仅控制端可用；同一端口串行。
 * 成功：响应体即文件原始字节（application/octet-stream），元数据放在 X-Xmodem-* 响应头；
 * 失败：502 JSON `{ ok:false, error, ... }`。
 */
export async function handleXmodemReceive(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  url: URL,
  audience: Audience
): Promise<void> {
  try {
    const clientId = url.searchParams.get("clientId") || "";
    const session = resolveSessionOrFail(registry, url.searchParams.get("port"), res, audience);
    if (!session) return;
    const permErr = checkController(session, clientId);
    if (permErr) throw new HttpError(403, permErr);
    if (session.isXferActive()) throw new HttpError(409, `串口 ${session.port} 正在 XMODEM 传输中`);

    const modeRaw = (url.searchParams.get("mode") || "crc").toLowerCase();
    const mode = (["auto", "crc", "checksum", "1k"].includes(modeRaw) ? modeRaw : "crc") as XmodemMode;
    const num = (key: string, def: number, min: number, max: number): number => {
      const raw = url.searchParams.get(key);
      if (raw === null || raw === "") return def;
      const v = Number(raw);
      return Number.isFinite(v) && v >= min && v <= max ? v : def;
    };
    const label = url.searchParams.get("label") || "xmodem-receive.bin";
    session.touchClient(clientId);

    const result = await session.xmodemReceive({
      mode,
      label,
      timeoutMs: num("timeoutMs", 3000, 100, 60000),
      handshakeTimeoutMs: num("handshakeMs", 10000, 0, 3600000), // 0 = 一直等
      maxRetries: num("retries", 10, 0, 100000),                 // 0 = 不限次数
      padByte: num("pad", 0x1a, 0, 255),
      trimPad: url.searchParams.get("trimPad") !== "0",
    });

    if (!result.ok) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: false,
        error: result.error,
        port: session.port,
        label,
        receivedBytes: result.receivedBytes,
        blocks: result.blocks,
        retries: result.retries,
        crc: result.crc,
        elapsedMs: result.elapsedMs,
      }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": result.data.length,
      "Content-Disposition": 'attachment; filename="xmodem-receive.bin"',
      "Cache-Control": "no-store",
      "X-Xmodem-Bytes": String(result.receivedBytes),
      "X-Xmodem-Blocks": String(result.blocks),
      "X-Xmodem-Retries": String(result.retries),
      "X-Xmodem-Crc": result.crc ? "1" : "0",
      "X-Xmodem-Elapsed-Ms": String(result.elapsedMs),
      "X-Xmodem-Port": encodeURIComponent(session.port),
    });
    res.end(result.data);
  } catch (err) {
    sendError(res, err);
  }
}

/** POST /send-file?clientId=xxx — 把请求体原始字节写入串口（二进制安全，不追加行尾、不等响应）
 *  前端按块上传（默认 16KB/块），避免超大请求体；仅控制端可用。 */
export async function handleSendFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  url: URL,
  audience: Audience
): Promise<void> {
  try {
    const clientId = url.searchParams.get("clientId") || "";
    // 先按端口寻址（多路时必填 port），再做权限判定
    const session = resolveSessionOrFail(registry, url.searchParams.get("port"), res, audience);
    if (!session) return;
    // 权限前置：非控制端直接拒绝（不注册幽灵客户端，也不产生副作用）
    const permErr = checkController(session, clientId);
    if (permErr) throw new HttpError(403, permErr);
    // XMODEM 传输期间禁止普通写：两条字节流混在一起，两边都会坏
    if (session.isXferActive()) {
      throw new HttpError(409, `串口 ${session.port} 正在 XMODEM 传输中，普通发送已暂停（可先取消传输）`);
    }
    // 体量上限要在串口状态之前判定，否则超大块永远拿不到 413
    const Data = await readRawBytes(req);
    if (Data.length === 0) throw new HttpError(400, "空请求体");
    session.touchClient(clientId);
    await session.writeBuffer(Data);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, sent: Data.length, port: session.port }));
  } catch (err) {
    sendError(res, err);
  }
}

/** POST /connect */
export async function handleConnect(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  audience: Audience,
  watcher?: PortWatcher
): Promise<void> {
  try {
    const body = await parseBody<ConnectRequestBody & { clientId?: string }>(req);
    if (!body.port || typeof body.port !== "string") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "缺少 port 参数" }));
      return;
    }
    // 远程受众：私有端口按"不存在"处理
    if (audience === "remote" && registry.isPrivate(body.port)) {
      notFoundInvisible(res);
      return;
    }
    // 该路已经打开且有控制端时，只有【该路】的控制端可以重连（不影响其他端口）；
    // 无控制端时放行（不应因"暂时没人持有控制权"而 403）
    const existing = registry.get(body.port, audience);
    if (existing && existing.isActive() && existing.controllerClientId) {
      const permErr = checkController(existing, body.clientId);
      if (permErr) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: permErr }));
        return;
      }
    }
    const br = typeof body.baudRate === "number" && body.baudRate > 0 ? body.baudRate : 115200;
    const session = await registry.open(body.port, br);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, ...session.getStatus(), openPorts: registry.openPortNames() }));
    watcher?.notify();   // open 标注变化：推给端口列表订阅者
  } catch (err) {
    sendError(res, err);
  }
}

/** POST /disconnect — 必须指定 port；要全关必须显式 all:true */
export async function handleDisconnect(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  audience: Audience,
  watcher?: PortWatcher
): Promise<void> {
  try {
    const body = await parseBody<{ clientId?: string; port?: string; all?: boolean }>(req);
    const plan = registry.planStop(body.port, body.all, audience);
    if (!plan.ok) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: plan.error, openPorts: registry.openPortNames(audience) }));
      return;
    }
    // 权限：逐端口判定（该路没有控制端时允许，保持与旧行为一致）
    for (const name of plan.ports) {
      const session = registry.get(name, audience);
      if (session && session.controllerClientId && session.controllerClientId !== body.clientId) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `无权限: 需要 ${name} 的控制端权限`, port: name }));
        return;
      }
    }
    const closed: string[] = [];
    for (const name of plan.ports) {
      await registry.close(name);
      closed.push(name);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, closed, openPorts: registry.openPortNames() }));
    watcher?.notify();
  } catch (err) {
    sendError(res, err);
  }
}

/** POST /privacy { port, private } — 仅本机可管理；切成私有时立刻踢掉该端口的远程连接 */
export async function handleSetPrivacy(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  watcher?: PortWatcher
): Promise<void> {
  try {
    const body = await parseBody<{ port?: string; private?: boolean; clientId?: string }>(req);
    const port = (body.port || "").trim();
    if (!port) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "缺少 port 参数" }));
      return;
    }
    const session = registry.get(port); // 本机受众
    // 权限：端口正在运行时，必须是【它当前的控制端】—— 本机监视端也不得改可见性
    if (session && session.isActive()) {
      const permErr = checkController(session, body.clientId);
      if (permErr) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: `需要 ${port} 的本机控制权（${permErr}）`, port }));
        return;
      }
    }
    const wantPrivate = body.private === true;
    registry.setPrivate(port, wantPrivate);
    // 切成"仅本机可见"时立即断开该端口上已有的远程连接（不能切了还让它们继续收数据）
    const kicked = wantPrivate && session ? session.disconnectRemoteClients() : 0;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, port, private: wantPrivate, kicked, privatePorts: registry.listPrivate() }));
    watcher?.notify();   // 可见性变化：远程订阅者的端口列表要跟着增删
  } catch (err) {
    sendError(res, err);
  }
}

/** POST /send */
export function handleSend(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  url: URL,
  audience: Audience
): void {
  readBodyRaw(req).then(async (body) => {
    try {
      const raw = JSON.parse(body) as SendRequestBody & { clientId?: string; port?: string };
      const { command, lineEnding, clientId } = raw;
      if (!command || typeof command !== "string") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "缺少 command 参数" }));
        return;
      }
      // 端口可来自 body 或查询串；多路时必填（否则 400 并列出候选）
      const session = resolveSessionOrFail(registry, raw.port ?? url.searchParams.get("port"), res, audience);
      if (!session) return;

      const le = typeof lineEnding === "string" ? lineEnding : "\n";
      // 流式写入 (空行尾) 不需要控制权；完整命令需要控制端权限
      if (le !== "") {
        session.pruneStaleClients();
        // 全新 clientId 直接 /send：注册该端口；但**只有在还没有控制端时**才自动接管。
        // 多串口场景下绝不允许"用新 clientId 静默夺走某一路的控制权"。
        if (clientId && typeof clientId === "string" && !session.isRegistered(clientId)) {
          session.registerClient(clientId);
          if (!session.controllerClientId) session.setController(clientId);
        }
        if (clientId && typeof clientId === "string") session.touchClient(clientId);
        const permErr = checkController(session, clientId);
        if (permErr) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: permErr, port: session.port }));
          return;
        }
      }
      // /send 仅负责原始写入，不等待响应；响应等待使用 MCP serial_send
      await session.sendRaw(command, le);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, port: session.port }));
    } catch (err) {
      sendError(res, err);
    }
  }).catch((err) => {
    sendError(res, err);
  });
}

/** POST /request-control — 申请控制权（按端口；多路时需在 body 里带 port） */
export async function handleRequestControl(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  audience: Audience
): Promise<void> {
  try {
    const body = await parseBody<{ clientId?: string; port?: string }>(req);
    const clientId = body.clientId;
    if (!clientId || typeof clientId !== "string") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "缺少 clientId" }));
      return;
    }
    const session = resolveSessionOrFail(registry, body.port, res, audience);
    if (!session) return;

    if (session.isController(clientId)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, message: `已经是 ${session.port} 的控制端` }));
      return;
    }
    // 未注册的 clientId 不能申请控制权（与 /force-control 一致：先连 SSE/WS 或经 /send 注册）
    if (!session.isRegistered(clientId)) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "clientId 未注册（需先连接 SSE / WebSocket 或经 /send 注册）" }));
      return;
    }
    const controller = session.controllerClientId;
    if (!controller) {
      // 该路没有控制端，直接提升
      session.setController(clientId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, message: `已自动成为 ${session.port} 的控制端` }));
      return;
    }

    // 清除该端口上这个申请人之前待处理的请求
    const key = pendingKey(session.port, clientId);
    const prevTimeout = pendingRequests.get(key);
    if (prevTimeout) clearTimeout(prevTimeout);

    // 向【该端口】的当前控制端发送申请
    session.sendToClient(controller, "control-request", {
      requesterId: clientId,
      port: session.port,
      timestamp: Date.now(),
    });

    // 10 秒超时自动同意
    const timeoutId = setTimeout(() => {
      pendingRequests.delete(key);
      if (session.controllerClientId === controller) {
        session.setController(clientId);
        session.sendToClient(clientId, "control-response", {
          approved: true,
          autoApproved: true,
        });
      }
    }, 10000);
    pendingRequests.set(key, timeoutId);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, port: session.port, message: "已发送申请，等待控制端响应（10 秒超时自动同意）" }));
  } catch (err) {
    sendError(res, err);
  }
}

/** POST /respond-control — 控制端响应申请（按端口） */
export async function handleRespondControl(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  audience: Audience
): Promise<void> {
  try {
    const body = await parseBody<{ clientId?: string; requesterId?: string; approve?: boolean; port?: string }>(req);
    const clientId = body.clientId;
    const requesterId = body.requesterId;
    const approve = body.approve === true;

    if (!clientId || !requesterId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "缺少参数" }));
      return;
    }
    const session = resolveSessionOrFail(registry, body.port, res, audience);
    if (!session) return;

    if (!session.isController(clientId)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `只有 ${session.port} 的控制端可以响应申请` }));
      return;
    }

    // 清除超时
    const key = pendingKey(session.port, requesterId);
    const timeoutId = pendingRequests.get(key);
    if (timeoutId) {
      clearTimeout(timeoutId);
      pendingRequests.delete(key);
    }

    if (approve) {
      session.setController(requesterId);
    }

    // 通知申请人
    session.sendToClient(requesterId, "control-response", {
      approved: approve,
      autoApproved: false,
      port: session.port,
    });

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, approved: approve, port: session.port }));
  } catch (err) {
    sendError(res, err);
  }
}

/** POST /force-control — 强制接管控制权（按端口） */
export async function handleForceControl(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  audience: Audience
): Promise<void> {
  try {
    const body = await parseBody<{ clientId?: string; port?: string }>(req);
    const clientId = body.clientId;
    if (!clientId || typeof clientId !== "string") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "缺少 clientId" }));
      return;
    }
    const session = resolveSessionOrFail(registry, body.port, res, audience);
    if (!session) return;

    if (session.isController(clientId)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, message: `已经是 ${session.port} 的控制端` }));
      return;
    }

    // 未注册 clientId 不构成接管（修复假成功 200）
    if (!session.isRegistered(clientId)) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "clientId 未注册（需先连 /events 或 /send 自动注册）" }));
      return;
    }

    // 清除该端口上该申请人之前待处理的请求
    const key = pendingKey(session.port, clientId);
    const timeoutId = pendingRequests.get(key);
    if (timeoutId) {
      clearTimeout(timeoutId);
      pendingRequests.delete(key);
    }

    session.setController(clientId);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, port: session.port, message: `已强制接管 ${session.port} 的控制权` }));
  } catch (err) {
    sendError(res, err);
  }
}

/** GET /events — SSE 实时数据流（按端口订阅：?port=COM3；多路时必填，否则 400） */
export function handleSSE(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  registry: PortRegistry,
  url: URL,
  audience: Audience
): void {
  const clientId = url.searchParams.get("clientId");
  if (!clientId) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("缺少 clientId 参数");
    return;
  }
  const name = url.searchParams.get("name") || "Anonymous";
  const ip = (req.socket.remoteAddress || "127.0.0.1").replace(/^::ffff:/, "");

  // 浏览器 EventSource 的重连请求：端口已不在（拔掉/关闭/被设为私有）时回 204 ——
  // 按 SSE 规范 204 会让浏览器安静停止重连（普通 API 请求仍得到 400/404 + 可读错误）
  if (String(req.headers.accept || "").includes("text/event-stream")) {
    const wanted = (url.searchParams.get("port") || "").trim();
    const alive = wanted
      ? !(audience === "remote" && registry.isPrivate(wanted)) && registry.resolve(wanted, audience).ok
      : registry.resolve("", audience).ok;
    if (!alive) {
      res.writeHead(204);
      res.end();
      return;
    }
  }

  // 先按端口寻址（失败会回 400/404 并说明候选端口），再建立 SSE 流
  const session = resolveSessionOrFail(registry, url.searchParams.get("port"), res, audience);
  if (!session) return;

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });

  res.write(": connected\n\n");
  session.addClient(clientId, res, name, ip);

  // 20s 心跳：代理/客户端空闲断开后服务端残连接不回收；ping 保持长连接
  const heartbeat = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(heartbeat);
    }
  }, 20000);

  // 发送结构化状态事件（含受众与私有标记：它们是"按连接"的信息，只有这里能准确给出）
  const statusPayload = JSON.stringify({
    ...session.getStatus(),
    openPorts: registry.openPortNames(audience),
    audience,
    private: registry.isPrivate(session.port),
  });
  // retry 调短：端口重开时，旧 EventSource 自动重连能较快接上新会话
  res.write(`retry: 500\nevent: status\ndata: ${statusPayload}\n\n`);

  // 已有缓冲区数据同样按需推送（与 WS 一致：默认不给历史，?replay=1 才给）
  const existingData = url.searchParams.get("replay") === "1" ? session.buffer.getAll() : "";
  if (existingData) {
    res.write(
      `data: ${JSON.stringify({
        timestamp: Date.now(),
        port: session.port,
        text: existingData,
      })}\n\n`
    );
  }

  req.on("close", () => {
    clearInterval(heartbeat);
    // 传入 res 进行身份校验，避免旧连接断开误删新连接
    session.removeClient(clientId, res);
  });
}
