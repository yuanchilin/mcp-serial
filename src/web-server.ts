import * as http from "http";
import * as os from "os";
import { exec } from "child_process";
import { WebSocketServer } from "ws";
import type { PortRegistry } from "./port-registry.js";
import { PortWatcher } from "./port-watcher.js";
import { getViewerHTML } from "./viewer-html.js";
import { createThrottledLogger, rejectLogWindowMs } from "./log-throttle.js";
import { audienceOf, clientIp, notFoundInvisible } from "./web/http-utils.js";
import {
  requestSourceAllowed, authPass, handleLogin, createLoginLimiter,
  loginPageHtml, setWebPassword, isPasswordMode, isOpenMode,
  redirectPageCredentialToCookie,
} from "./web/security.js";
import {
  handleStatus, handleGetPorts, handleVendorAsset, handleXmodemSend, handleXmodemCancel,
  handleXmodemReceive, handleSendFile, handleConnect, handleDisconnect, handleSetPrivacy, handleSend,
  handleRequestControl, handleRespondControl, handleForceControl, handleSSE,
} from "./web/handlers.js";
import { handleMCPHttp, type MCPServerFactory } from "./web/mcp-http.js";

export { setWebPassword };

/**
 * 重复拒绝日志限流：页面在串口未打开时 WS 每 1.5s、SSE 每 2s 重试，
 * 逐条打印会把日志刷爆。首次立刻打印、窗口内压掉、窗口末补一行汇总。
 * 窗口值由 rejectLogWindowMs() 解析（空串按默认，不会误关限流）。
 */
const logReject = createThrottledLogger({ windowMs: rejectLogWindowMs() });

// ============================================================================
// 浏览器打开工具
// ============================================================================

let browserOpened = false;

/** 打开 URL：使用系统默认浏览器。仅当显式设置 WEB_AUTO_OPEN=true 或调用 open_web_monitor 工具时触发；启动时默认不打开。 */
export function openBrowser(url: string): boolean {
  if (browserOpened) {
    console.error(`[WebServer] 浏览器已打开，跳过: ${url}`);
    return false;
  }
  browserOpened = true;

  // 不再使用 `code --open-url`（新版 VS Code 中该参数是布尔开关、不接受 URL，
  // 只会弹出空窗口且退出码为 0，导致默认浏览器兜底永远不执行）。
  // 直接用系统默认浏览器。
  const platform = process.platform;
  let command: string;
  if (platform === "win32") {
    command = `start "" "${url}"`;
  } else if (platform === "darwin") {
    command = `open "${url}"`;
  } else {
    command = `xdg-open "${url}"`;
  }
  exec(command, (err) => {
    if (err) {
      console.error(`[WebServer] 无法自动打开浏览器: ${err.message}`);
    }
  });
  return true;
}

// ============================================================================
// 局域网 IP 检测
// ============================================================================

/** 获取本机局域网 IPv4 地址列表 */
export function getLanIPs(): string[] {
  const Result: string[] = [];
  const Interfaces = os.networkInterfaces();
  for (const Name of Object.keys(Interfaces)) {
    const Ifaces = Interfaces[Name];
    if (!Ifaces) continue;
    for (const Iface of Ifaces) {
      if (Iface.family === "IPv4" && !Iface.internal) {
        Result.push(Iface.address);
      }
    }
  }
  return Result;
}

// ============================================================================
// Web 监视器服务器
// ============================================================================

// ============================================================================
// Web 监视器服务器
// ============================================================================

export function startWebServer(
  port: number,
  registry: PortRegistry,
  autoOpenBrowser: boolean = false,
  mcpServerFactory?: MCPServerFactory,
  appVersion?: string,
  onStarted?: (actualPort: number) => void,
  password?: string
): http.Server {
  if (password !== undefined) setWebPassword(password); // 启动时手动输入可覆盖
  const loginLimiter = createLoginLimiter(); // 登录失败限速（按服务器实例隔离）
  // 服务端统一监听串口列表：单一扫描源 + /events/ports SSE 推送（页面不再各自轮询 /ports）
  const portWatcher = new PortWatcher(registry);
  portWatcher.start();
  const server = http.createServer((req, res) => {
    // 来源防护：Host 白名单（防 DNS rebinding）+ Origin 同源（防浏览器跨站请求直达本机接口）
    // 说明：不再下发 CORS 通配头——本页面与接口同源，不需要跨域；非浏览器客户端不受影响。
    if (!requestSourceAllowed(req)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const host = req.headers.host || `localhost:${port}`;
    const url = new URL(req.url || "/", `http://${host}`);
    // 受众：只有回环来源算本机；远程受众看不到（也操作不了）私有端口
    const audience = audienceOf(req);

    // POST /api/login — 远程登录（密码比对，成功发会话令牌）[免认证]
    if (req.method === "POST" && url.pathname === "/api/login") {
      handleLogin(req, res, loginLimiter);
      return;
    }

    // 认证：本机免密 / token 放行 / 密码模式远程需会话
    if (!authPass(req, url)) {
      const wantsPage = req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html");
      if (wantsPage && isPasswordMode()) {
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
        res.end(loginPageHtml());
      } else {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "未授权：远程访问需要密码登录" }));
      }
      return;
    }

    // ---- 端口可见性（仅本机客户端可管理；远程一律 404）----
    if (url.pathname === "/privacy") {
      if (audience === "remote") {
        notFoundInvisible(res);
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ private: registry.listPrivate(), audience }));
        return;
      }
      if (req.method === "POST") {
        handleSetPrivacy(req, res, registry, portWatcher);
        return;
      }
    }

    // POST /send — Web 终端发送命令
    if (req.method === "POST" && url.pathname === "/send") {
      handleSend(req, res, registry, url, audience);
      return;
    }

    // POST /connect — Web 终端连接串口
    if (req.method === "POST" && url.pathname === "/connect") {
      handleConnect(req, res, registry, audience, portWatcher);
      return;
    }

    // POST /send-file — 浏览器上传文件原始字节（二进制安全）
    if (req.method === "POST" && url.pathname === "/send-file") {
      handleSendFile(req, res, registry, url, audience);
      return;
    }

    // POST /xmodem-send — 用 XMODEM 协议把整份文件发给设备（仅控制端；同一端口串行）
    if (req.method === "POST" && url.pathname === "/xmodem-send") {
      handleXmodemSend(req, res, registry, url, audience);
      return;
    }

    // POST /xmodem-cancel — 取消进行中的 XMODEM 传输
    if (req.method === "POST" && url.pathname === "/xmodem-cancel") {
      handleXmodemCancel(req, res, registry, audience);
      return;
    }

    // POST /xmodem-receive — 用 XMODEM 从设备接收文件（仅控制端；同一端口串行）
    if (req.method === "POST" && url.pathname === "/xmodem-receive") {
      handleXmodemReceive(req, res, registry, url, audience);
      return;
    }

    // POST /disconnect — Web 终端断开串口（必须指定 port；全关必须显式 all:true）
    if (req.method === "POST" && url.pathname === "/disconnect") {
      handleDisconnect(req, res, registry, audience, portWatcher);
      return;
    }

    // POST /request-control — 申请控制权
    if (req.method === "POST" && url.pathname === "/request-control") {
      handleRequestControl(req, res, registry, audience);
      return;
    }

    // POST /respond-control — 响应控制权申请
    if (req.method === "POST" && url.pathname === "/respond-control") {
      handleRespondControl(req, res, registry, audience);
      return;
    }

    // POST /force-control — 强制接管控制权
    if (req.method === "POST" && url.pathname === "/force-control") {
      handleForceControl(req, res, registry, audience);
      return;
    }

    // GET /events/ports — 全局端口列表 SSE（服务端统一扫描，列表变化时推送）
    if (url.pathname === "/events/ports") {
      if (req.method !== "GET") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "仅支持 GET" }));
        return;
      }
      portWatcher.subscribe(req, res, audience).catch(() => { try { res.end(); } catch { /* ignore */ } });
      return;
    }

    // GET /events — SSE 实时数据流（按端口订阅：?port=COM3；多路时必填）
    if (url.pathname === "/events") {
      handleSSE(req, res, registry, url, audience);
      return;
    }

    // ====================================================================
    // MCP over Streamable HTTP — 远程 MCP 客户端连接（SDK v2；POST/GET/DELETE 同一端点）
    // ====================================================================

    // /mcp — Streamable HTTP：POST 发消息、GET 收流、DELETE 结束会话
    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      handleMCPHttp(req, res, registry, mcpServerFactory, appVersion, audience).catch((err: Error) => {
        console.error("[MCP-HTTP] error:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // 旧 legacy SSE 端点：已随 SDK v2 移除，给出明确迁移提示（而不是静默 404）
    if (url.pathname === "/mcp/sse" || url.pathname === "/mcp/message") {
      res.writeHead(410, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({
        error: "legacy HTTP+SSE 传输已移除（SDK v2 起改由 Streamable HTTP 提供）",
        use: `http://${host}/mcp`,
      }));
      return;
    }

    // GET /ports — 列出可用串口（标注哪些已被本服务打开；远程看不到私有端口）
    if (url.pathname === "/ports") {
      handleGetPorts(req, res, registry, audience, portWatcher);
      return;
    }

    // GET /status — 串口状态（?port= 指定；省略时单路返回扁平结构，多路返回摘要）
    if (url.pathname === "/status") {
      handleStatus(res, registry, url, audience);
      return;
    }

    // GET /vendor/xterm.js|css — 本地前端资源（离线可用）
    if (url.pathname.startsWith("/vendor/")) {
      handleVendorAsset(res, url.pathname.slice("/vendor/".length));
      return;
    }

    // GET /
    if (url.pathname === "/" || url.pathname === "/index.html") {
      // 页面 URL 带 ?token= / ?session= 时先换取 HttpOnly Cookie 并 302 去掉 URL 里的凭据
      if (req.method === "GET" && redirectPageCredentialToCookie(url, res)) return;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate" });
      res.end(getViewerHTML());
      return;
    }

    // 404
    res.writeHead(404);
    res.end("Not Found");
  });

  // WebSocket — Xterm.js 真终端
  const wss = new WebSocketServer({ server });
  // http server 的 EADDRINUSE 由下方 error 处理担当（端口回退）；
  // wss attach 同一 server，listen 失败时 ws 库也会向 wss emit error，这里吞掉避免未捕获崩溃
  wss.on("error", (err: Error) => {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") {
      console.error(`[WebServer] WebSocket 错误: ${err.message}`);
    }
  });
  wss.on("connection", (ws, req) => {
    // 来源防护（WS 升级不走 HTTP 回调，需单独校验）
    if (!requestSourceAllowed(req)) {
      try { ws.close(1008, "forbidden"); } catch { /* ignore */ }
      return;
    }
    // WebSocket 升级不走上面的 HTTP 回调，需在此单独走认证（本机免密 / token / 远程会话）
    const wsUrl = new URL(req.url || "/", "http://localhost");
    if (!authPass(req, wsUrl)) {
      try { ws.close(1008, "unauthorized"); } catch { /* ignore */ }
      return;
    }
    const name = (req.headers["user-agent"] || "ws").slice(0, 20);
    const clientId = wsUrl.searchParams.get("clientId") || undefined;
    const wsAudience = audienceOf(req);
    const wsIp = clientIp(req);
    const wantedPort = (wsUrl.searchParams.get("port") || "").trim();
    // 远程受众：私有端口一律不挂载（连存在性都不确认）
    if (wsAudience === "remote" && wantedPort && registry.isPrivate(wantedPort)) {
      logReject("[WebServer] WS 拒绝连接", `${wantedPort} 对远程不可见`);
      try { ws.close(1008, "not found"); } catch { /* 忽略 */ }
      return;
    }
    // 按端口挂载：多路且未指定 port 时拒绝连接，避免把 A 口数据推给在看 B 口的人
    const resolved = registry.resolve(wantedPort, wsAudience);
    if (!resolved.ok) {
      logReject("[WebServer] WS 拒绝连接", String(resolved.error));
      try { ws.close(1008, "port required"); } catch { /* 忽略 */ }
      return;
    }
    resolved.session.addWSClient(ws, name, clientId, wsIp, {
      // 历史回放按需：只有显式 ?replay=1 才补发缓冲（新窗口默认空终端）
      replay: wsUrl.searchParams.get("replay") === "1",
    });
  });

  // 端口自动回退：配置端口被占用时递增尝试（最多额外 10 个），实际端口由 listening 回调获取
  let currentPort = port;
  const tryListen = () => {
    server.listen(currentPort, "0.0.0.0");
  };
  server.once("listening", () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : currentPort;
    const LanIPs = getLanIPs();
    console.error(`[WebServer] 串口实时终端: http://localhost:${actualPort}`);
    // 局域网 IP 合并为一行，避免多 IP 逐行刷屏
    if (LanIPs.length > 0) {
      console.error(`[WebServer] 局域网访问: ${LanIPs.map((ip) => `http://${ip}:${actualPort}`).join(", ")}`);
      console.error(`[WebServer] 提示: 如果局域网其他电脑无法访问，请检查 Windows 防火墙是否放行端口 ${actualPort}`);
    }
    if (mcpServerFactory) {
      console.error(`[WebServer] MCP over Streamable HTTP: http://localhost:${actualPort}/mcp`);
    }
    if (isOpenMode()) {
      console.error("[WebServer] ⚠️ 未设置访问密码/令牌：局域网内任何设备都可访问（建议设置 SERIAL_WEB_PASSWORD 或 SERIAL_WEB_TOKEN）");
    }
    onStarted?.(actualPort);
    if (autoOpenBrowser) {
      openBrowser(`http://localhost:${actualPort}`);
    }
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      if (currentPort - port < 10) {
        console.error(`[WebServer] 端口 ${currentPort} 被占用，尝试 ${currentPort + 1}`);
        currentPort += 1;
        tryListen();
      } else {
        console.error(`[WebServer] 端口 ${port}~${currentPort} 均被占用，Web 监视器未启动`);
        console.error(`[WebServer] 请释放端口或设置环境变量 WEB_PORT 指定其他端口`);
      }
    } else {
      console.error(`[WebServer] 启动失败: ${err.message}`);
    }
  });

  server.on("close", () => portWatcher.stop());
  tryListen();

  return server;
}
