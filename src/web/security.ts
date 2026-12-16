import * as http from "http";
import * as os from "os";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { isLocal, clientIp, parseBody, sendError } from "./http-utils.js";

// ============================================================================
// Web 安全：来源防护（Host 白名单 + Origin 同源）+ 远程访问认证
// ============================================================================

/** 读取已配置的可选访问令牌（默认空 = 关闭鉴权，向后兼容） */
function getConfiguredToken(): string {
  return process.env.SERIAL_WEB_TOKEN || "";
}

/** 恒时比较两个字符串（先做 SHA-256 摘要对齐长度，再用 timingSafeEqual 防计时侧信道） */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

// ============================================================================
// 来源防护：Host 白名单（防 DNS rebinding）+ Origin 同源校验（防跨站请求）
// ============================================================================

/** Host 白名单缓存：避免每请求都遍历网络接口；SERIAL_ALLOWED_HOSTS 变化时立即失效 */
let hostNamesCache: { names: Set<string>; expiresAt: number; extra: string } | null = null;
const HOST_NAMES_TTL_MS = 30_000;

/** 允许的 Host 名（不含端口）：本机回环 / 本机网卡 IP / 主机名 / SERIAL_ALLOWED_HOSTS */
function allowedHostnames(): Set<string> {
  const extraRaw = process.env.SERIAL_ALLOWED_HOSTS || "";
  const now = Date.now();
  if (hostNamesCache && hostNamesCache.extra === extraRaw && now < hostNamesCache.expiresAt) {
    return hostNamesCache.names;
  }
  const set = new Set<string>(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);
  const hn = os.hostname().toLowerCase();
  if (hn) {
    set.add(hn);
    set.add(`${hn}.local`);
  }
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) set.add(i.address.toLowerCase());
  }
  for (const extra of extraRaw.split(",")) {
    const h = extra.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (h) set.add(h);
  }
  hostNamesCache = { names: set, expiresAt: now + HOST_NAMES_TTL_MS, extra: extraRaw };
  return set;
}

/** 提取 Host 头里的主机名（小写、去掉 IPv6 方括号与端口） */
function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}

/** 请求 Host 是否在白名单内（攻击者域名解析到 127.0.0.1 时 Host 仍是攻击者域名，会在这里被拒） */
function hostAllowed(req: http.IncomingMessage): boolean {
  const name = hostnameOf(req.headers.host);
  return !!name && allowedHostnames().has(name);
}

/** 若带 Origin 头，必须与当前 Host 同源（浏览器跨站请求必带 Origin；非浏览器客户端不带则放行） */
function originAllowed(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const o = new URL(origin);
    if (o.protocol !== "http:" && o.protocol !== "https:") return false;
    const host = req.headers.host ? new URL(`http://${req.headers.host}`).host.toLowerCase() : "";
    return !!host && o.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/** 来源防护总入口：Host 白名单 + Origin 同源 */
export function requestSourceAllowed(req: http.IncomingMessage): boolean {
  return hostAllowed(req) && originAllowed(req);
}

// ============================================================================
// 远程访问密码认证（SERIAL_WEB_PASSWORD）
//  - 本机(回环)访问免密；远程访问需密码（登录后发会话令牌，写入 HttpOnly Cookie）
//  - 未设密码（env 空且未手动输入）→ 免密模式，一切开放（现状行为）
// ============================================================================

/** 本次运行的访问密码（env 或启动时手动输入，index.ts 传入）；空 = 免密模式 */
let WEB_PASSWORD = process.env.SERIAL_WEB_PASSWORD || "";

/** 登录会话: token -> 过期时间戳 */
const sessions = new Map<string, number>();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 小时上限（过期后需重新登录）
const SESSION_MAX_AGE_SEC = SESSION_TTL_MS / 1000;
const SESSION_COOKIE = "mcp_serial_session";

/** 解析 Cookie 头 */
function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

/** 取会话令牌：优先 HttpOnly Cookie（新登录方式），兼容旧的 ?session= 查询参数 */
function sessionTokenOf(req: http.IncomingMessage, url: URL): string | null {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE] || url.searchParams.get("session");
}

/** 会话 Cookie 头（HttpOnly + SameSite=Strict） */
function sessionCookieHeader(session: string): string {
  return `${SESSION_COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}`;
}

/** 会话数量上限（默认 256，可用 SERIAL_WEB_MAX_SESSIONS 覆盖，最小 1） */
function maxSessions(): number {
  const n = Number.parseInt(process.env.SERIAL_WEB_MAX_SESSIONS || "256", 10);
  return Number.isFinite(n) && n >= 1 ? n : 256;
}

/** 登录限速键：默认 socket 地址；显式 SERIAL_TRUST_PROXY=1/true 时取 X-Forwarded-For 第一项（受信反代场景） */
function loginClientKey(req: http.IncomingMessage): string {
  if (/^(1|true|yes)$/i.test(process.env.SERIAL_TRUST_PROXY || "")) {
    const xff = req.headers["x-forwarded-for"];
    const raw = Array.isArray(xff) ? xff[0] : xff;
    const first = (raw || "").split(",")[0].trim();
    if (first) return first;
  }
  return clientIp(req);
}

/** 登录失败限速：同一 IP 60 秒内最多失败 5 次（每台 Web 服务器实例独立计数） */
export function createLoginLimiter() {
  const WINDOW_MS = 60_000;
  const MAX_FAILS = 5;
  const fails = new Map<string, number[]>();
  const recent = (ip: string, now: number): number[] => (fails.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  return {
    blocked(ip: string): boolean {
      const now = Date.now();
      const arr = recent(ip, now);
      if (arr.length > 0) fails.set(ip, arr);
      else fails.delete(ip);
      return arr.length >= MAX_FAILS;
    },
    fail(ip: string): void {
      const now = Date.now();
      const arr = recent(ip, now);
      arr.push(now);
      fails.set(ip, arr);
    },
    reset(ip: string): void {
      fails.delete(ip);
    },
  };
}
type LoginLimiter = ReturnType<typeof createLoginLimiter>;

/** 设置访问密码（启动时手动输入后调用） */
export function setWebPassword(p: string): void {
  WEB_PASSWORD = p || "";
}

/** 是否启用了密码模式（未授权访问页面时决定返回登录页） */
export function isPasswordMode(): boolean {
  return !!WEB_PASSWORD;
}

/** 是否完全开放（未设密码也未设令牌） */
export function isOpenMode(): boolean {
  return !WEB_PASSWORD && !getConfiguredToken();
}

/** 校验登录会话令牌是否有效 */
function sessionValid(token: string | null): boolean {
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (Date.now() > exp) { sessions.delete(token); return false; }
  return true;
}

/**
 * 认证总入口：本机免密 / 有效会话 / token / 密码模式 / 免密模式
 * - 有效会话（密码登录或 ?token= 换取的 Cookie，兼容 ?session=）直接放行
 * - 配置了 SERIAL_WEB_TOKEN：远程必须携带正确令牌（Bearer / ?token=）或有效会话，不再因未设密码而放行
 * - 配置了 SERIAL_WEB_PASSWORD：远程需登录会话
 * - 两者都未配置：免密模式（仅由来源防护挡跨站请求）
 */
export function authPass(req: http.IncomingMessage, url: URL): boolean {
  if (isLocal(req)) return true; // 本机免密
  if (sessionValid(sessionTokenOf(req, url))) return true;
  const t = getConfiguredToken();
  if (t) {
    const auth = req.headers["authorization"];
    if (typeof auth === "string" && auth.startsWith("Bearer ") && safeEqual(auth.slice(7), t)) return true;
    const q = url.searchParams.get("token");
    if (q && safeEqual(q, t)) return true;
    return false; // 配了 token 且无有效会话/令牌 → 拒绝
  }
  if (WEB_PASSWORD) return false; // 密码模式远程需会话
  return true; // 免密模式（无密码无令牌开放）
}

/** 清理过期会话（避免 sessions 只增不减） */
function pruneExpiredSessions(now = Date.now()): void {
  for (const [token, exp] of sessions) {
    if (now > exp) sessions.delete(token);
  }
}

/** 生成一次性登录会话令牌（超上限时先淘汰最老的会话） */
function createSession(): string {
  const now = Date.now();
  pruneExpiredSessions(now);
  const limit = maxSessions();
  while (sessions.size >= limit) {
    const oldest = sessions.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
  const t = randomUUID();
  sessions.set(t, now + SESSION_TTL_MS);
  return t;
}

/**
 * 页面 URL 携带凭据时转成 HttpOnly 会话 Cookie：
 *  - ?token=<有效令牌> → 签发会话 Cookie 并 302 到去掉 token 的地址
 *    （避免令牌留在历史记录 / Referer / 日志；返回 true 表示已响应）
 *  - ?session=<有效会话> → 不跳转（兼容旧链接，保持 200），但顺手把同一会话写入 Cookie，
 *    后续请求即可脱离 URL 里的 session
 */
export function redirectPageCredentialToCookie(url: URL, res: http.ServerResponse): boolean {
  const t = getConfiguredToken();
  const qToken = url.searchParams.get("token");
  const qSession = url.searchParams.get("session");

  if (t && qToken && safeEqual(qToken, t)) {
    const cookieSession = createSession();
    const clean = new URL(url.toString());
    clean.searchParams.delete("token");
    res.writeHead(302, {
      "Location": clean.pathname + clean.search,
      "Set-Cookie": sessionCookieHeader(cookieSession),
      "Cache-Control": "no-store",
    });
    res.end();
    return true;
  }
  if (qSession && sessionValid(qSession)) {
    res.setHeader("Set-Cookie", sessionCookieHeader(qSession));
  }
  return false;
}

/** 远程无会话时的登录页（深色极简，与终端风格一致） */
export function loginPageHtml(): string {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<title>串口终端 · 授权访问</title>
<style>
body{background:#000;color:#ccc;font:14px Consolas,monospace;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.card{background:#161616;border:1px solid #333;padding:36px 44px;border-radius:8px;width:320px}
h1{font-size:15px;color:#4caf50;margin:0 0 20px}
label{display:block;color:#888;font-size:12px;margin-bottom:6px}
input{width:100%;box-sizing:border-box;background:#000;color:#ccc;border:1px solid #444;padding:8px 10px;font:inherit;margin-bottom:16px;border-radius:4px}
button{width:100%;background:#2d5a2d;color:#fff;border:none;padding:9px;font:inherit;border-radius:4px;cursor:pointer}
button:hover{background:#3a7a3a}
.err{color:#f66;font-size:12px;margin-top:10px;display:none}
</style></head>
<body><div class="card">
<h1>🔒 串口终端 · 授权访问</h1>
<label>访问密码</label>
<input type="password" id="pwd" placeholder="请输入密码" autofocus>
<button id="btn">登录</button>
<div class="err" id="err">密码错误，请重试</div>
</div>
<script>
const pwd=document.getElementById('pwd'),btn=document.getElementById('btn'),err=document.getElementById('err');
async function login(){
  if(!pwd.value)return;
  const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({pwd:pwd.value})});
  if(r.ok){location.href='/';}
  else{err.style.display='block';pwd.value='';pwd.focus();}
}
btn.onclick=login;pwd.addEventListener('keydown',e=>{if(e.key==='Enter')login();});
</script></body></html>`;
}

/** POST /api/login — 恒时比对密码；成功后签发会话令牌（写 HttpOnly Cookie，JSON 里也返回以兼容旧客户端） */
export function handleLogin(req: http.IncomingMessage, res: http.ServerResponse, limiter: LoginLimiter): void {
  const ip = loginClientKey(req);
  if (limiter.blocked(ip)) {
    res.writeHead(429, { "Content-Type": "application/json; charset=utf-8", "Retry-After": "60" });
    res.end(JSON.stringify({ ok: false, error: "登录失败次数过多，请稍后再试" }));
    return;
  }
  parseBody<{ pwd?: string }>(req)
    .then(({ pwd }) => {
      if (pwd && WEB_PASSWORD && safeEqual(pwd, WEB_PASSWORD)) {
        limiter.reset(ip);
        const session = createSession();
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": sessionCookieHeader(session),
        });
        res.end(JSON.stringify({ ok: true, session }));
      } else {
        limiter.fail(ip);
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "密码错误" }));
      }
    })
    .catch((e) => sendError(res, e));
}
