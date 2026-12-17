import { SerialPort } from "serialport";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Audience, PortRegistry } from "./port-registry.js";

type RawPort = Awaited<ReturnType<typeof SerialPort.list>>[number];
export type AnnotatedPort = RawPort & { open: boolean; baudRate?: number };

/** 把一次扫描结果按受众过滤/标注（与 GET /ports 的响应形状一致） */
export function annotatePorts(list: RawPort[], registry: PortRegistry, audience: Audience): AnnotatedPort[] {
  return list
    // 远程受众：私有端口连"设备存在"都不暴露
    .filter((p) => registry.visible(p.path, audience))
    .map((p) => {
      const session = registry.get(p.path, audience);
      const active = !!session && session.isActive();
      return { ...p, open: active, baudRate: active ? session!.getStatus().baudRate : undefined };
    });
}

export interface PortWatcherOptions {
  /** Windows 等平台无系统事件时的兜底扫描间隔（毫秒） */
  intervalMs?: number;
  /** 设备枚举函数（测试可注入假实现） */
  lister?: () => Promise<RawPort[]>;
}

interface WatchClient {
  res: ServerResponse;
  audience: Audience;
  heartbeat: ReturnType<typeof setInterval>;
}

/**
 * 串口列表统一监听：服务端单一扫描源 + SSE 推送端口列表变化。
 * - Windows：定时枚举（SerialPort.list 实测 <1ms）兜底，默认 500ms；
 * - Linux / WSL / 其他：额外用 fs.watch('/dev') 监听设备节点事件，插拔即时触发扫描（定时器仍兜底防漏事件）。
 * 页面不再各自轮询 /ports，而是订阅 /events/ports 接收推送。
 */
export class PortWatcher {
  private raw: RawPort[] | null = null;
  private signature = "";
  private timer: ReturnType<typeof setInterval> | null = null;
  private devWatcher: fs.FSWatcher | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private scanInFlight: Promise<void> | null = null;
  private clients = new Set<WatchClient>();
  private stopped = false;
  private intervalMs: number;
  private lister: () => Promise<RawPort[]>;

  constructor(private registry: PortRegistry, opts: PortWatcherOptions = {}) {
    this.intervalMs = Math.max(100, opts.intervalMs ?? 500);
    this.lister = opts.lister ?? (() => SerialPort.list());
  }

  start(): void {
    if (this.timer || this.stopped) return;
    void this.scanNow();
    this.timer = setInterval(() => { void this.scanNow(); }, this.intervalMs);
    this.timer.unref?.();
    // 非 Windows：监听 /dev 设备节点变化（Linux/WSL 的 devtmpfs 支持 inotify）
    if (process.platform !== "win32") {
      try {
        const w = fs.watch("/dev", { persistent: false }, () => this.scheduleScan());
        w.on("error", () => {
          try { w.close(); } catch { /* ignore */ }
        });
        this.devWatcher = w;
      } catch {
        /* /dev 不可监听：退回定时扫描 */
      }
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.debounce) { clearTimeout(this.debounce); this.debounce = null; }
    try { this.devWatcher?.close(); } catch { /* ignore */ }
    this.devWatcher = null;
    for (const c of [...this.clients]) {
      clearInterval(c.heartbeat);
      try { c.res.end(); } catch { /* 连接已失效 */ }
    }
    this.clients.clear();
  }

  private scheduleScan(): void {
    if (this.stopped || this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.scanNow();
    }, 100);
    this.debounce.unref?.();
  }

  /** 立刻重新枚举一次；列表有变化才广播给订阅者 */
  scanNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.scanInFlight) return this.scanInFlight;
    this.scanInFlight = (async () => {
      let list: RawPort[];
      try {
        list = await this.lister();
      } catch {
        return;
      }
      const sig = list
        .map((p) => `${p.path}\u0000${p.manufacturer ?? ""}`)
        .sort()
        .join("\u0001");
      if (this.raw !== null && sig === this.signature) return;
      this.raw = list;
      this.signature = sig;
      this.broadcast();
    })().finally(() => {
      this.scanInFlight = null;
    });
    return this.scanInFlight;
  }

  /** 当前端口列表（按受众过滤 + 标注 open/baudRate）；缓存未建时同步等一次扫描 */
  async getPorts(audience: Audience = "local"): Promise<AnnotatedPort[]> {
    if (this.raw === null) await this.scanNow();
    return annotatePorts(this.raw ?? [], this.registry, audience);
  }

  /** 打开/关闭/可见性变化后通知订阅者（列表本身没变，但标注变了） */
  notify(): void {
    this.broadcast();
  }

  private broadcast(): void {
    if (this.clients.size === 0) return;
    const cache = new Map<Audience, string>();
    for (const c of [...this.clients]) {
      let data = cache.get(c.audience);
      if (data === undefined) {
        data = JSON.stringify(annotatePorts(this.raw ?? [], this.registry, c.audience));
        cache.set(c.audience, data);
      }
      try {
        c.res.write(`event: ports\ndata: ${data}\n\n`);
      } catch {
        this.clients.delete(c);
      }
    }
  }

  /** GET /events/ports：建立端口列表 SSE 订阅，先推一份当前完整列表 */
  async subscribe(req: IncomingMessage, res: ServerResponse, audience: Audience): Promise<void> {
    const ports = await this.getPorts(audience);
    if (this.stopped) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "服务已关闭" }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\nretry: 1000\n\n");
    res.write(`event: ports\ndata: ${JSON.stringify(ports)}\n\n`);

    const heartbeat = setInterval(() => {
      try { res.write(": ping\n\n"); } catch { clearInterval(heartbeat); }
    }, 20000);
    heartbeat.unref?.();
    const client: WatchClient = { res, audience, heartbeat };
    this.clients.add(client);
    req.on("close", () => {
      clearInterval(heartbeat);
      this.clients.delete(client);
    });
  }
}
