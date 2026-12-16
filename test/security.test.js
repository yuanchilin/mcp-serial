// ============================================================================
//  安全加固测试
//  覆盖：来源防护（Host 白名单 / Origin 同源 / 无通配 CORS）、会话 Cookie、
//        登录失败限速、SERIAL_WEB_TOKEN 未配密码时的强制校验、WS 来源拒绝
//  单用例顺序执行（node:test 顶层测试共享 web-server 模块级密码状态）
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import WebSocket from "ws";
import { PortRegistry } from "../build/port-registry.js";
import { startWebServer } from "../build/web-server.js";

function lanIP() {
  for (const ifaces of Object.values(os.networkInterfaces() || {})) {
    for (const i of ifaces || []) {
      if (i.family === "IPv4" && !i.internal) return i.address;
    }
  }
  return "127.0.0.1";
}

function startServer(password) {
  const registry = new PortRegistry(1024);
  let actualPort = null;
  const server = startWebServer(0, registry, false, undefined, undefined, (p) => { actualPort = p; }, password);
  return new Promise((resolve) => {
    server.once("listening", () => {
      resolve({
        server,
        port: actualPort,
        base: `http://127.0.0.1:${actualPort}`,
        remote: `http://${lanIP()}:${actualPort}`,
      });
    });
  });
}

function rawRequest({ host = "127.0.0.1", port, path = "/", method = "GET", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, method, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const close = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); });

test("来源防护：跨站 Origin / 非法 Host 一律 403，同源与无 Origin 放行，通配 CORS 已移除", async () => {
  const s = await startServer("origin-pw");
  try {
    // 同源 Origin（浏览器页面正常访问）→ 放行
    const same = await rawRequest({ port: s.port, path: "/status", headers: { Origin: `http://127.0.0.1:${s.port}` } });
    assert.equal(same.status, 200, "同源 Origin 应放行");
    // 无 Origin（curl / MCP 客户端等非浏览器）→ 放行
    const none = await rawRequest({ port: s.port, path: "/status" });
    assert.equal(none.status, 200, "无 Origin 应放行");

    // 跨站 Origin（即使来源是本机回环，本机免密也不能被恶意网页利用）→ 403
    const evil = await rawRequest({ port: s.port, path: "/status", headers: { Origin: "http://evil.example" } });
    assert.equal(evil.status, 403, "跨站 Origin 应 403");
    // Origin: null（沙箱 iframe / file://）→ 403
    const nullOrigin = await rawRequest({ port: s.port, path: "/status", headers: { Origin: "null" } });
    assert.equal(nullOrigin.status, 403, "Origin: null 应 403");
    // DNS rebinding：Host 是攻击者域名（哪怕 Origin 与 Host 同源）→ 403
    const rebind = await rawRequest({ port: s.port, path: "/status", headers: { Host: "evil.example", Origin: "http://evil.example" } });
    assert.equal(rebind.status, 403, "非法 Host 应 403");

    // 跨站 POST /send 被挡在路由之前
    const evilPost = await rawRequest({
      port: s.port, path: "/send", method: "POST",
      headers: { Origin: "http://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ command: "x", clientId: "c" }),
    });
    assert.equal(evilPost.status, 403, "跨站 POST 应 403");

    // 不再下发通配 CORS 头；OPTIONS 预检也不放行跨域
    assert.equal(same.headers["access-control-allow-origin"], undefined, "不应有通配 CORS 头");
    assert.equal(none.headers["access-control-allow-origin"], undefined, "不应有通配 CORS 头");
    const pre = await rawRequest({ port: s.port, path: "/status", method: "OPTIONS" });
    assert.equal(pre.status, 204, "同源/无来源预检返回 204");
    assert.equal(pre.headers["access-control-allow-origin"], undefined, "预检不应有通配 CORS 头");
  } finally {
    await close(s.server);
  }
});

test("登录会话：下发 HttpOnly SameSite=Strict Cookie，远程凭 Cookie 访问，登录页不再把 session 拼进 URL", async () => {
  const s = await startServer("cookie-pw");
  try {
    const login = await fetch(`${s.remote}/api/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pwd: "cookie-pw" }),
    });
    assert.equal(login.status, 200, "正确密码应 200");
    const setCookie = login.headers.get("set-cookie") || "";
    assert.match(setCookie, /mcp_serial_session=/, "应下发会话 Cookie");
    assert.match(setCookie, /HttpOnly/i, "Cookie 应为 HttpOnly");
    assert.match(setCookie, /SameSite=Strict/i, "Cookie 应为 SameSite=Strict");
    const cookie = setCookie.split(";")[0];

    // 只带 Cookie（不带 ?session=）即可访问页面与接口
    const page = await fetch(`${s.remote}/`, { headers: { Cookie: cookie } });
    assert.equal(page.status, 200, "带会话 Cookie 应放行页面");
    const api = await fetch(`${s.remote}/status`, { headers: { Cookie: cookie } });
    assert.equal(api.status, 200, "带会话 Cookie 应放行接口");

    // 未登录页面（登录页）不应包含 ?session= 跳转
    const anon = await fetch(`${s.remote}/`);
    assert.equal(anon.status, 401);
    const html = await anon.text();
    assert.ok(!html.includes("?session="), "登录页不应把 session 拼进 URL");

    // 兼容旧的 ?session= 查询参数（但不再由登录流程生成）
    const { session } = await login.json();
    const legacy = await fetch(`${s.remote}/status?session=${encodeURIComponent(session)}`);
    assert.equal(legacy.status, 200, "旧的 ?session= 方式仍兼容");

    // 伪造 Cookie 不行
    const fake = await fetch(`${s.remote}/status`, { headers: { Cookie: "mcp_serial_session=not-a-real-session" } });
    assert.equal(fake.status, 401, "伪造会话 Cookie 应 401");
  } finally {
    await close(s.server);
  }
});

test("登录限速：同一 IP 连续失败 5 次后锁 60 秒（正确密码也 429 + Retry-After）", async () => {
  const s = await startServer("rate-pw");
  try {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${s.remote}/api/login`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pwd: "wrong" }),
      });
      assert.equal(r.status, 401, `第 ${i + 1} 次错误密码应 401`);
    }
    const locked = await fetch(`${s.remote}/api/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pwd: "rate-pw" }),
    });
    assert.equal(locked.status, 429, "失败 5 次后应 429 锁定");
    assert.ok(locked.headers.get("retry-after"), "应返回 Retry-After");
  } finally {
    await close(s.server);
  }
});

test("SERIAL_WEB_TOKEN：未设密码时远程也必须带正确令牌（修复原先直接放行的绕过）", async () => {
  const prev = process.env.SERIAL_WEB_TOKEN;
  process.env.SERIAL_WEB_TOKEN = "tok-123";
  const s = await startServer("");
  try {
    const none = await fetch(`${s.remote}/status`);
    assert.equal(none.status, 401, "无令牌应 401");
    const wrong = await fetch(`${s.remote}/status`, { headers: { Authorization: "Bearer nope" } });
    assert.equal(wrong.status, 401, "错误令牌应 401");
    const okBearer = await fetch(`${s.remote}/status`, { headers: { Authorization: "Bearer tok-123" } });
    assert.equal(okBearer.status, 200, "正确 Bearer 令牌应放行");
    const okQuery = await fetch(`${s.remote}/status?token=tok-123`);
    assert.equal(okQuery.status, 200, "正确 ?token= 应放行");
    const local = await fetch(`${s.base}/status`);
    assert.equal(local.status, 200, "本机仍免密");
  } finally {
    if (prev === undefined) delete process.env.SERIAL_WEB_TOKEN;
    else process.env.SERIAL_WEB_TOKEN = prev;
    await close(s.server);
  }
});

test("页面凭据去 URL：?token= 换取 HttpOnly 会话 Cookie 并 302；?session= 同理", async () => {
  const prevToken = process.env.SERIAL_WEB_TOKEN;
  process.env.SERIAL_WEB_TOKEN = "page-tok";
  const s = await startServer("");
  try {
    const host = new URL(s.remote).hostname;
    const tokenUrl = `/?token=page-tok`;

    // 远程用 ?token= 打开页面 → 302 到去掉 token 的地址，同时下发 HttpOnly Cookie
    const page = await rawRequest({ host, port: s.port, path: tokenUrl });
    assert.equal(page.status, 302, "带 token 的页面请求应 302");
    assert.equal(page.headers.location, "/", "跳转地址应去掉 token");
    const setCookie = String(page.headers["set-cookie"] || "");
    assert.match(setCookie, /mcp_serial_session=/, "应下发会话 Cookie");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookie = setCookie.split(";")[0];

    // 浏览器随后用 Cookie 访问页面与接口
    const clean = await rawRequest({ host, port: s.port, path: "/", headers: { Cookie: cookie } });
    assert.equal(clean.status, 200, "带会话 Cookie 应正常返回页面");
    const api = await rawRequest({ host, port: s.port, path: "/status", headers: { Cookie: cookie } });
    assert.equal(api.status, 200, "带会话 Cookie 应可访问接口");

    // 非浏览器客户端仍可直接用 token 调接口
    const apiToken = await rawRequest({ host, port: s.port, path: "/status?token=page-tok" });
    assert.equal(apiToken.status, 200, "接口仍兼容 ?token=");

    // 错误 token 不跳转也不发 Cookie；无凭据 401
    const bad = await rawRequest({ host, port: s.port, path: "/?token=wrong" });
    assert.equal(bad.status, 401, "错误 token 应 401");
    assert.equal(bad.headers["set-cookie"], undefined, "错误 token 不应下发 Cookie");
    const anon = await rawRequest({ host, port: s.port, path: "/" });
    assert.equal(anon.status, 401, "无凭据应 401");
  } finally {
    if (prevToken === undefined) delete process.env.SERIAL_WEB_TOKEN;
    else process.env.SERIAL_WEB_TOKEN = prevToken;
    await close(s.server);
  }

  // 旧的 ?session= 页面链接：保持 200 不跳转，但顺手把同一会话写入 Cookie
  const s2 = await startServer("legacy-pw");
  try {
    const login = await fetch(`${s2.remote}/api/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pwd: "legacy-pw" }),
    });
    assert.equal(login.status, 200);
    const { session } = await login.json();
    const host = new URL(s2.remote).hostname;
    const page = await rawRequest({ host, port: s2.port, path: `/?session=${encodeURIComponent(session)}` });
    assert.equal(page.status, 200, "旧 ?session= 页面链接仍应直接放行（兼容）");
    const cookie = String(page.headers["set-cookie"] || "").split(";")[0];
    assert.equal(cookie, `mcp_serial_session=${session}`, "应把原会话写入 Cookie");
    const api = await rawRequest({ host, port: s2.port, path: "/status", headers: { Cookie: cookie } });
    assert.equal(api.status, 200, "后续仅凭 Cookie 即可访问");
  } finally {
    await close(s2.server);
  }
});

test("会话数量上限：超过 SERIAL_WEB_MAX_SESSIONS 时淘汰最老会话", async () => {
  const prev = process.env.SERIAL_WEB_MAX_SESSIONS;
  process.env.SERIAL_WEB_MAX_SESSIONS = "2";
  const s = await startServer("cap-pw");
  try {
    const cookies = [];
    for (let i = 0; i < 3; i++) {
      const login = await fetch(`${s.remote}/api/login`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pwd: "cap-pw" }),
      });
      assert.equal(login.status, 200);
      cookies.push(String(login.headers.get("set-cookie") || "").split(";")[0]);
    }
    const oldest = await fetch(`${s.remote}/status`, { headers: { Cookie: cookies[0] } });
    assert.equal(oldest.status, 401, "最老会话应被淘汰");
    const second = await fetch(`${s.remote}/status`, { headers: { Cookie: cookies[1] } });
    assert.equal(second.status, 200, "较新的会话仍有效");
    const newest = await fetch(`${s.remote}/status`, { headers: { Cookie: cookies[2] } });
    assert.equal(newest.status, 200, "最新会话有效");
  } finally {
    if (prev === undefined) delete process.env.SERIAL_WEB_MAX_SESSIONS;
    else process.env.SERIAL_WEB_MAX_SESSIONS = prev;
    await close(s.server);
  }
});

test("SERIAL_ALLOWED_HOSTS 动态生效；SERIAL_TRUST_PROXY 启用后按 X-Forwarded-For 隔离登录限速", async () => {
  const prevHosts = process.env.SERIAL_ALLOWED_HOSTS;
  const prevProxy = process.env.SERIAL_TRUST_PROXY;
  delete process.env.SERIAL_ALLOWED_HOSTS;
  const s = await startServer("proxy-pw");
  try {
    // 默认白名单拒绝自定义 Host
    const denied = await rawRequest({ port: s.port, path: "/status", headers: { Host: "custom.example" } });
    assert.equal(denied.status, 403, "默认不允许自定义 Host");
    // 设置 SERIAL_ALLOWED_HOSTS 后（缓存应随 env 变化失效）放行
    process.env.SERIAL_ALLOWED_HOSTS = "custom.example";
    const allowed = await rawRequest({ port: s.port, path: "/status", headers: { Host: "custom.example" } });
    assert.equal(allowed.status, 200, "加入白名单后应允许自定义 Host");
    delete process.env.SERIAL_ALLOWED_HOSTS;

    // 启用可信代理：不同 X-Forwarded-For 客户端各自计数
    process.env.SERIAL_TRUST_PROXY = "1";
    const loginAs = (xff, pwd) => fetch(`${s.remote}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": xff },
      body: JSON.stringify({ pwd }),
    });
    for (let i = 0; i < 5; i++) {
      const r = await loginAs("203.0.113.1", "wrong");
      assert.equal(r.status, 401);
    }
    const locked = await loginAs("203.0.113.1", "proxy-pw");
    assert.equal(locked.status, 429, "该转发 IP 应被锁定");
    const other = await loginAs("203.0.113.2", "proxy-pw");
    assert.equal(other.status, 200, "另一个转发 IP 不应受影响");
  } finally {
    if (prevHosts === undefined) delete process.env.SERIAL_ALLOWED_HOSTS;
    else process.env.SERIAL_ALLOWED_HOSTS = prevHosts;
    if (prevProxy === undefined) delete process.env.SERIAL_TRUST_PROXY;
    else process.env.SERIAL_TRUST_PROXY = prevProxy;
    await close(s.server);
  }
});

test("WebSocket 来源防护：跨站 Origin 握手被关闭（1008 forbidden）", async () => {
  const s = await startServer("");
  try {
    const result = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/?port=COM3`, { headers: { Origin: "http://evil.example" } });
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
      ws.on("error", () => resolve({ code: "error", reason: "" }));
    });
    assert.equal(result.code, 1008, "跨站 WS 应以 1008 关闭");
    assert.equal(result.reason, "forbidden", "关闭原因应为 forbidden");
  } finally {
    await close(s.server);
  }
});
