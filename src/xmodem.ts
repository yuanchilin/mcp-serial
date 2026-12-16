// ============================================================================
//  XMODEM 发送端引擎（发送方向：PC → 设备）
//  · 变体：XMODEM（128B + 8 位校验和）/ XMODEM-CRC（128B + CRC16）/ XMODEM-1K（1024B + CRC16）
//  · 握手由**接收端**发起：先等 'C'（CRC 模式）；收到 NAK 则退回校验和模式
//  · 重传：每块最多 maxRetries 次（超时与 NAK 都算）；1K 连续 3 次被 NAK 自动退回 128B
//    （退回时块号不变、只把该块的 128 字节先发出去，这正是 128B-only 接收端期望的行为）
//  · 帧间间隔：可选 gapMs（默认 0）——每帧（含第 1 帧）写之前先等一会儿，规避对"帧到达时机"
//    敏感的 ROM（详见 XmodemOptions.gapMs）
//  · 取消：AbortSignal，随时可中断，返回 ok:false / error:'已取消'
//  只依赖 XmodemIO（写字节 + 按超时读字节），所以单元测试可以直接喂脚本化 IO。
//  协议参考：XMODEM 规范（SOH/STX、块号与反码、CRC-16/XMODEM、EOT/ACK）
// ============================================================================

export const X = {
  SOH: 0x01,
  STX: 0x02,
  EOT: 0x04,
  ACK: 0x06,
  NAK: 0x15,
  CAN: 0x18,
  CRC_CHAR: 0x43, // 'C'
} as const;

export type XmodemMode = "auto" | "crc" | "checksum" | "1k";

export interface XmodemIO {
  write(buf: Buffer): Promise<void>;
  /** 等到至少一个字节到达；超时返回空 Buffer */
  read(timeoutMs: number): Promise<Buffer>;
}

export interface XmodemProgress {
  phase: "handshake" | "sending" | "finishing" | "done" | "error";
  sentBytes: number;
  totalBytes: number;
  block: number;
  totalBlocks: number;
  retries: number;
  blockSize: number;
  crc: boolean;
  elapsedMs: number;
  rateBps: number;
  message?: string;
}

export interface XmodemResult {
  ok: boolean;
  sentBytes: number;
  retries: number;
  blockSize: number;
  crc: boolean;
  elapsedMs: number;
  error?: string;
}

export interface XmodemOptions {
  mode?: XmodemMode;
  /** 每块等应答的超时（默认 3000 ms） */
  timeoutMs?: number;
  /** 等接收端握手字符的超时（默认 10000 ms）；**<= 0 表示一直等**（直到对端回应或取消） */
  handshakeTimeoutMs?: number;
  /** 每块重试上限（默认 10，即最多尝试 11 次）；**<= 0 表示不限次数**，一直等到回应或取消 */
  maxRetries?: number;
  /** 末块补位字节（默认 0x1A） */
  padByte?: number;
  /**
   * **帧间强制间隔**（毫秒，默认 0）：每写一帧（块或 EOT）之前先等这么久，**第 1 帧也算**。
   *
   * 为什么需要：部分 ROM bootloader 对"帧的到达时机"敏感 ——
   *   · 收到握手 'C' 的同一瞬间就发第 1 帧：它会 ACK 收下，但内部状态没对，**紧接着第 2 帧被 CAN**；
   *   · 回完 ACK 后有一小段"收不了数"的窗口（写 SRAM/Flash、重挂 RX），紧接着发下一帧会被当垃圾。
   * 给它一个固定间隔就稳了。实测（ALPS FPGA ROM @115200，116 KB / 912 块）：
   * gapMs=0 时第 1 块 ACK 成功、第 2 帧必被 CAN；加间隔后全程 0 重传。
   *
   * 对端在等数据期间会一直发握手字符（'C'/NAK），所以"第 1 帧前也等一下"不会错过握手窗口。
   */
  gapMs?: number;
  onProgress?: (p: XmodemProgress) => void;
  signal?: AbortSignal;
}

/** 内部：取消 / 对端 CAN */
class XmodemCancelled extends Error {}
class XmodemPeerAbort extends Error {}

const CRC_TABLE = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 8;
    for (let j = 0; j < 8; j++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
    t[i] = c;
  }
  return t;
})();

/** CRC-16/XMODEM（poly 0x1021、初值 0、不反射）。标准校验向量："123456789" → 0x31C3 */
export function crc16(buf: Buffer): number {
  let crc = 0;
  for (const b of buf) crc = (((crc << 8) & 0xffff) ^ CRC_TABLE[((crc >> 8) ^ b) & 0xff]) & 0xffff;
  return crc & 0xffff;
}

/** 8 位累加校验和（XMODEM 原始模式） */
export function checksum8(buf: Buffer): number {
  let s = 0;
  for (const b of buf) s = (s + b) & 0xff;
  return s;
}

/** 打一个数据块：[SOH|STX][块号][255-块号][数据 128|1024][CRC16 高位,低位 | 8 位校验和] */
export function buildBlock(blockNo: number, payload: Buffer, useCrc: boolean): Buffer {
  const seq = blockNo & 0xff;
  const head = Buffer.from([payload.length === 1024 ? X.STX : X.SOH, seq, (0xff - seq) & 0xff]);
  const tail = useCrc
    ? (() => {
        const c = crc16(payload);
        return Buffer.from([(c >> 8) & 0xff, c & 0xff]);
      })()
    : Buffer.from([checksum8(payload)]);
  return Buffer.concat([head, payload, tail]);
}

export class XmodemSender {
  private pending = Buffer.alloc(0);
  private opt: Required<Pick<XmodemOptions, "timeoutMs" | "handshakeTimeoutMs" | "maxRetries" | "padByte" | "gapMs">> & XmodemOptions;

  constructor(private io: XmodemIO, opts: XmodemOptions = {}) {
    // 注意：调用方可能显式传 undefined（如工具参数未提供），不能让它覆盖默认值
    const pick = <T>(v: T | undefined, d: T): T => (v === undefined ? d : v);
    this.opt = {
      ...opts,
      timeoutMs: pick(opts.timeoutMs, 3000),
      handshakeTimeoutMs: pick(opts.handshakeTimeoutMs, 10000),
      maxRetries: pick(opts.maxRetries, 10),
      padByte: pick(opts.padByte, 0x1a),
      gapMs: pick(opts.gapMs, 0),
    };
  }

  private checkAbort(): void {
    if (this.opt.signal?.aborted) throw new XmodemCancelled("已取消");
  }

  /**
   * 等一个帧间间隔；**期间被取消要立刻返回**，不能干等满 gapMs
   * （否则 gapMs=5000 时点取消要等 5 秒才停，与"取消立刻生效"冲突）。
   */
  private async gap(): Promise<void> {
    const ms = this.opt.gapMs;
    if (!(ms > 0)) return;
    const sig = this.opt.signal;
    if (!sig) { await new Promise((r) => setTimeout(r, ms)); return; }
    if (sig.aborted) return;
    await new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); sig.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms);
      sig.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * 写一帧（数据块或 EOT）：先等 gapMs 再写 —— 见 XmodemOptions.gapMs。
   * **第 1 帧也要等**（不是"紧跟握手 'C' 就发"）：实测 ALPS FPGA ROM 上，第 1 帧紧跟 'C' 时
   * 会"ACK 收下但状态不对"，紧接着第 2 帧就被 CAN；让它等一次就正常。
   * 重传同一帧同样先等（无害，且能救回被 NAK 的情况）。
   */
  private async writeFrame(buf: Buffer): Promise<void> {
    if (this.opt.gapMs > 0) {
      await this.gap();
      this.checkAbort();
    }
    await this.io.write(buf);
  }

  /** 读一个字节（先吃内部缓冲），超时返回 null */
  private async readByte(timeoutMs: number): Promise<number | null> {
    if (this.pending.length > 0) {
      const b = this.pending[0];
      this.pending = this.pending.subarray(1);
      return b;
    }
    this.checkAbort();
    const got = await this.io.read(timeoutMs);
    if (!got || got.length === 0) return null;
    this.pending = Buffer.from(got);
    const b = this.pending[0];
    this.pending = this.pending.subarray(1);
    return b;
  }

  /**
   * 等一个"我们关心的"控制字节；timeoutMs <= 0 表示**一直等**（直到有回应或取消）。
   *
   * `acceptCrc` 决定 `'C'` 算不算有效应答：
   *   · 握手阶段要（`'C'` = 对端发起 CRC 模式）→ true
   *   · 等块 ACK / EOT ACK 时**不能要** —— 接收端在等下一块时会周期性 ping `'C'`，
   *     把它当应答会让发送端误判"没收到 ACK"→ 重传同一块 → 对端收到重复块号 → CAN。
   *     （实测 ALPS FPGA ROM：把 'C' 当应答时表现为"第 1 块成功、重传 1 次、随后 CAN"。）
   */
  private async waitControl(timeoutMs: number, acceptCrc = true): Promise<number | null> {
    const forever = !(timeoutMs > 0);
    const deadline = forever ? Infinity : Date.now() + timeoutMs;
    for (;;) {
      this.checkAbort();
      const left = forever ? 500 : deadline - Date.now();
      if (!forever && left <= 0) return null;
      const b = await this.readByte(left);
      if (b === null) {
        if (!forever) return null;
        // 一直等：让出一次 macrotask 再继续等。
        // 若读取端"立刻返回空"，不加这一步会变成微任务紧循环、把定时器（含取消信号）饿死。
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      if (b === X.SOH || b === X.STX) continue; // 对端自己的数据，忽略
      if (b === X.ACK || b === X.NAK || b === X.CAN) return b;
      if (acceptCrc && b === X.CRC_CHAR) return b;
      // 其它字节（等 ACK 期间对端的 'C' ping、日志/回显）忽略
    }
  }

  /** 等接收端发起握手：'C' = CRC，NAK = 校验和 */
  private async handshake(): Promise<{ crc: boolean; blockSize: number } | null> {
    const mode = this.opt.mode || "auto";
    const b = await this.waitControl(this.opt.handshakeTimeoutMs);
    if (b === null) return null;
    if (b === X.CAN) throw new XmodemPeerAbort();
    // 由对端的握手字符决定校验方式（显式指定只影响块长与首选）
    const crc = b === X.CRC_CHAR ? true : b === X.NAK ? false : mode !== "checksum";
    return { crc, blockSize: mode === "1k" ? 1024 : 128 };
  }

  async send(data: Buffer): Promise<XmodemResult> {
    const t0 = Date.now();
    let sentBytes = 0;
    let retries = 0;
    let block = 0;
    let blockSize = 128;
    let crc = true;
    let totalBlocks = 0;

    const emit = (phase: XmodemProgress["phase"], message?: string): void => {
      const elapsedMs = Date.now() - t0;
      this.opt.onProgress?.({
        phase,
        sentBytes,
        totalBytes: data.length,
        block,
        totalBlocks,
        retries,
        blockSize,
        crc,
        elapsedMs,
        rateBps: Math.round(sentBytes / Math.max(elapsedMs / 1000, 1e-3)),
        message,
      });
    };
    const done = (ok: boolean, error?: string): XmodemResult => {
      emit(ok ? "done" : "error", error);
      return { ok, sentBytes, retries, blockSize, crc, elapsedMs: Date.now() - t0, error };
    };

    try {
      const hs = await this.handshake();
      if (!hs) {
        return done(false, "对端没有发起握手（没收到 'C' 或 NAK）—— 确认设备已进入 XMODEM 接收模式");
      }
      crc = hs.crc;
      blockSize = hs.blockSize;
      totalBlocks = Math.max(1, Math.ceil(data.length / blockSize));
      emit("handshake");

      let offset = 0;
      let nakStreak = 0;
      let guard = 0;
      const unlimited = !(this.opt.maxRetries > 0);      // maxRetries<=0 → 一直重试（直到回应或取消）
      const maxBlocks = Math.ceil(data.length / 128) + 1024; // 防呆：绝不无限循环
      while ((offset < data.length || block === 0) && guard++ < maxBlocks) {
        block++;
        let acked = false;
        for (let attempt = 0; unlimited || attempt <= this.opt.maxRetries; attempt++) {
          this.checkAbort();
          const payload = Buffer.alloc(blockSize, this.opt.padByte);
          data.copy(payload, 0, offset, Math.min(offset + blockSize, data.length));
          await this.writeFrame(buildBlock(block, payload, crc));
          if (attempt > 0) retries++;
          const r = await this.waitControl(this.opt.timeoutMs, false);   // 等 ACK：忽略对端的 'C' ping
          if (r === X.ACK) {
            acked = true;
            break;
          }
          if (r === X.CAN) throw new XmodemPeerAbort();
          if (r === X.NAK) nakStreak++;
          else nakStreak = 0; // 超时不清零：连续无应答同样说明该换小包
          if (blockSize === 1024 && nakStreak >= 3) {
            // 对端不吃 1K：退回 128B 重发这一块（块号不变）
            blockSize = 128;
            nakStreak = 0;
            totalBlocks = block - 1 + Math.max(1, Math.ceil((data.length - offset) / blockSize));
            emit("sending", "对端不接受 1K，已退回 128 字节块");
          } else if (unlimited && attempt > 0) {
            // 一直等模式：让界面看得出"还活着、在等对端"，而不是像卡死
            emit("sending", `等待对端应答（第 ${block} 块已重试 ${attempt} 次）`);
          }
        }
        if (!acked) {
          return done(false, `第 ${block} 块连续 ${this.opt.maxRetries + 1} 次没有 ACK（超时或被 NAK）`);
        }
        offset += blockSize;
        sentBytes = Math.min(offset, data.length);
        emit("sending");
      }

      emit("finishing");
      for (let attempt = 0; unlimited || attempt <= this.opt.maxRetries; attempt++) {
        this.checkAbort();
        await this.writeFrame(Buffer.from([X.EOT]));
        if (attempt > 0) retries++;
        const r = await this.waitControl(this.opt.timeoutMs, false);   // 等 EOT 的 ACK：同样忽略 'C' ping
        if (r === X.ACK) return done(true);
        if (r === X.CAN) throw new XmodemPeerAbort();
      }
      return done(false, "EOT 之后没有收到 ACK（对端可能没收到完整数据）");
    } catch (e) {
      if (e instanceof XmodemCancelled) return done(false, "已取消");
      if (e instanceof XmodemPeerAbort) return done(false, "对端发出 CAN，传输被中止");
      return done(false, e instanceof Error ? e.message : String(e));
    }
  }
}

// ============================================================================
//  XMODEM 接收端引擎（接收方向：设备 → PC）
//  · 接收端发起握手：crc 模式周期发 'C'，checksum 模式周期发 NAK
//  · 块长由帧头自动识别（SOH=128 / STX=1024），两种都能接
//  · 校验失败或超时回 NAK 请求重发；重复块（ACK 丢失导致）再次 ACK 但不重复写入
//  · EOT → 回 ACK 结束；trimPad=true（默认）去掉末尾连续的补位字节（默认 0x1A）
// ============================================================================

export interface XmodemReceiveProgress {
  phase: "handshake" | "receiving" | "done" | "error";
  receivedBytes: number;
  blocks: number;
  retries: number;
  blockSize: number;
  crc: boolean;
  elapsedMs: number;
  rateBps: number;
  message?: string;
}

export interface XmodemReceiveResult {
  ok: boolean;
  data: Buffer;
  receivedBytes: number;
  blocks: number;
  retries: number;
  crc: boolean;
  blockSize: number;
  elapsedMs: number;
  error?: string;
}

export interface XmodemReceiveOptions {
  /** 校验方式：crc（默认，发 'C'）/ checksum（发 NAK）；auto / 1k 在接收方向按 crc 处理（块长由帧头识别） */
  mode?: XmodemMode;
  /** 单次等待超时（默认 3000 ms） */
  timeoutMs?: number;
  /** 等待发送端开始传输的总时长（默认 10000 ms）；<= 0 表示一直等（期间周期性重发握手字符） */
  handshakeTimeoutMs?: number;
  /** 单块校验失败/超时的重试上限（默认 10）；<= 0 表示不限次数 */
  maxRetries?: number;
  /** 末块补位字节（默认 0x1A） */
  padByte?: number;
  /** 是否去掉末尾连续的补位字节（默认 true） */
  trimPad?: boolean;
  onProgress?: (p: XmodemReceiveProgress) => void;
  signal?: AbortSignal;
}

export class XmodemReceiver {
  private pending = Buffer.alloc(0);
  private opt: Required<Pick<XmodemReceiveOptions, "timeoutMs" | "handshakeTimeoutMs" | "maxRetries" | "padByte" | "trimPad">> & XmodemReceiveOptions;

  constructor(private io: XmodemIO, opts: XmodemReceiveOptions = {}) {
    // 注意：调用方可能显式传 undefined（如工具参数未提供），不能让它覆盖默认值
    const pick = <T>(v: T | undefined, d: T): T => (v === undefined ? d : v);
    this.opt = {
      ...opts,
      timeoutMs: pick(opts.timeoutMs, 3000),
      handshakeTimeoutMs: pick(opts.handshakeTimeoutMs, 10000),
      maxRetries: pick(opts.maxRetries, 10),
      padByte: pick(opts.padByte, 0x1a),
      trimPad: pick(opts.trimPad, true),
    };
  }

  private checkAbort(): void {
    if (this.opt.signal?.aborted) throw new XmodemCancelled("已取消");
  }

  /** 读一个字节（先吃内部缓冲），超时返回 null */
  private async readByte(timeoutMs: number): Promise<number | null> {
    if (this.pending.length > 0) {
      const b = this.pending[0];
      this.pending = this.pending.subarray(1);
      return b;
    }
    this.checkAbort();
    const got = await this.io.read(Math.max(1, timeoutMs));
    if (!got || got.length === 0) return null;
    this.pending = Buffer.from(got);
    const b = this.pending[0];
    this.pending = this.pending.subarray(1);
    return b;
  }

  /** 读满 n 个字节（带总超时）；超时或不足返回 null */
  private async readExact(n: number, timeoutMs: number): Promise<Buffer | null> {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    const deadline = Date.now() + Math.max(1, timeoutMs);
    while (off < n) {
      this.checkAbort();
      if (this.pending.length > 0) {
        const take = Math.min(n - off, this.pending.length);
        this.pending.copy(out, off, 0, take);
        this.pending = this.pending.subarray(take);
        off += take;
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) return null;
      const got = await this.io.read(left);
      if (!got || got.length === 0) {
        this.checkAbort();
        return null;
      }
      this.pending = Buffer.from(got);
    }
    return out;
  }

  private async writeCtrl(byte: number): Promise<void> {
    this.checkAbort();
    await this.io.write(Buffer.from([byte]));
  }

  /** 等下一帧起始字节（SOH/STX/EOT/CAN），其它噪声字节忽略 */
  private async waitFrameStart(timeoutMs: number): Promise<number | null> {
    const deadline = Date.now() + Math.max(1, timeoutMs);
    for (;;) {
      this.checkAbort();
      const left = deadline - Date.now();
      if (left <= 0) return null;
      const b = await this.readByte(left);
      if (b === null) {
        this.checkAbort();
        return null;
      }
      if (b === X.SOH || b === X.STX || b === X.EOT || b === X.CAN) return b;
    }
  }

  /** 发送握手字符并等发送端开始发数据；返回校验方式与首字节（SOH/STX/EOT） */
  private async handshake(): Promise<{ crc: boolean; firstByte: number } | null> {
    const crc = this.opt.mode !== "checksum";
    const hsChar = crc ? X.CRC_CHAR : X.NAK;
    const forever = !(this.opt.handshakeTimeoutMs > 0);
    const deadline = forever ? Infinity : Date.now() + this.opt.handshakeTimeoutMs;
    await this.writeCtrl(hsChar);
    for (;;) {
      this.checkAbort();
      const left = forever ? this.opt.timeoutMs : Math.min(this.opt.timeoutMs, deadline - Date.now());
      if (!forever && left <= 0) return null;
      const b = await this.readByte(left);
      if (b === null) {
        this.checkAbort();
        if (!forever && Date.now() >= deadline) return null;
        await this.writeCtrl(hsChar); // 周期性重发握手字符
        continue;
      }
      if (b === X.SOH || b === X.STX || b === X.EOT) return { crc, firstByte: b };
      if (b === X.CAN) throw new XmodemPeerAbort();
    }
  }

  async receive(): Promise<XmodemReceiveResult> {
    const t0 = Date.now();
    let receivedBytes = 0;
    let blocks = 0;
    let retries = 0;
    let blockSize = 128;
    let crc = true;
    const chunks: Buffer[] = [];

    const emit = (phase: XmodemReceiveProgress["phase"], message?: string): void => {
      const elapsedMs = Date.now() - t0;
      this.opt.onProgress?.({
        phase,
        receivedBytes,
        blocks,
        retries,
        blockSize,
        crc,
        elapsedMs,
        rateBps: Math.round(receivedBytes / Math.max(elapsedMs / 1000, 1e-3)),
        message,
      });
    };

    const done = (ok: boolean, error?: string): XmodemReceiveResult => {
      let data = Buffer.alloc(0);
      if (ok) {
        data = Buffer.concat(chunks);
        if (this.opt.trimPad && data.length > 0) {
          const pad = this.opt.padByte & 0xff;
          let end = data.length;
          while (end > 0 && data[end - 1] === pad) end--;
          data = data.subarray(0, end);
        }
        data = Buffer.from(data);
        receivedBytes = data.length;
      }
      emit(ok ? "done" : "error", error);
      return { ok, data, receivedBytes: data.length, blocks, retries, crc, blockSize, elapsedMs: Date.now() - t0, error };
    };

    try {
      const hs = await this.handshake();
      if (!hs) {
        return done(false, "发送端没有开始传输（握手超时）—— 确认设备已进入 XMODEM 发送模式");
      }
      crc = hs.crc;
      emit("handshake");

      const unlimited = !(this.opt.maxRetries > 0);
      let expecting = 1;
      let lastSeq: number | null = null;
      let firstHeader: number | null = hs.firstByte;
      let finished = false;
      let guard = 0;

      while (!finished) {
        if (++guard > 1_000_000) return done(false, "帧数异常，已中止");
        let accepted = false;
        for (let attempt = 0; unlimited || attempt <= this.opt.maxRetries; attempt++) {
          this.checkAbort();
          let header: number | null = firstHeader;
          firstHeader = null;
          if (header === null) header = await this.waitFrameStart(this.opt.timeoutMs);

          const fail = async (reason: string, clearPending = false): Promise<void> => {
            const canRetry = unlimited || attempt < this.opt.maxRetries;
            if (canRetry) {
              if (clearPending) this.pending = Buffer.alloc(0); // 超时/半帧：丢弃可能残留的残片
              retries++;
              await this.writeCtrl(X.NAK);
              emit("receiving", `${reason}，已发送 NAK 请求重发（第 ${retries} 次重试）`);
            }
          };

          if (header === null) {
            await fail(`等待第 ${expecting} 块超时`, true);
            continue;
          }
          if (header === X.CAN) throw new XmodemPeerAbort();
          if (header === X.EOT) {
            await this.writeCtrl(X.ACK);
            finished = true;
            accepted = true;
            break;
          }
          if (header !== X.SOH && header !== X.STX) continue;

          blockSize = header === X.STX ? 1024 : 128;
          const checkBytes = crc ? 2 : 1;
          const rest = await this.readExact(2 + blockSize + checkBytes, this.opt.timeoutMs);
          if (!rest) {
            await fail(`第 ${expecting} 块数据不完整或超时`, true);
            continue;
          }
          const seq = rest[0];
          const inv = rest[1];
          const payload = rest.subarray(2, 2 + blockSize);
          const tail = rest.subarray(2 + blockSize);
          if (((seq + inv) & 0xff) !== 0xff) {
            await fail(`第 ${seq} 块帧头校验失败`);
            continue;
          }
          const checkOk = crc
            ? (((tail[0] << 8) | tail[1]) === crc16(payload))
            : (tail[0] === checksum8(payload));

          if (seq === expecting) {
            if (!checkOk) {
              await fail(`第 ${seq} 块校验错误`);
              continue;
            }
            chunks.push(Buffer.from(payload));
            receivedBytes += payload.length;
            blocks++;
            lastSeq = seq;
            expecting = (seq + 1) & 0xff;
            await this.writeCtrl(X.ACK);
            emit("receiving");
            accepted = true;
            break;
          }
          if (lastSeq !== null && seq === lastSeq) {
            // 上一块的 ACK 丢失导致发送端重发：再次 ACK，但不重复写入
            await this.writeCtrl(X.ACK);
            emit("receiving", `收到重复块 ${seq}，已再次确认`);
            accepted = true;
            break;
          }
          // 块号不连续：协议已失步，发 CAN 中止
          await this.writeCtrl(X.CAN);
          await this.writeCtrl(X.CAN);
          return done(false, `块号不连续：期望 ${expecting}，收到 ${seq}`);
        }
        if (finished) break;
        if (!accepted) {
          await this.writeCtrl(X.CAN);
          await this.writeCtrl(X.CAN);
          return done(false, `第 ${expecting} 块连续校验失败或超时`);
        }
      }
      return done(true);
    } catch (e) {
      if (e instanceof XmodemCancelled) return done(false, "已取消");
      if (e instanceof XmodemPeerAbort) return done(false, "对端发出 CAN，传输被中止");
      return done(false, e instanceof Error ? e.message : String(e));
    }
  }
}
