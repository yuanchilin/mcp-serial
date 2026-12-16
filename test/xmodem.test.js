// ============================================================================
//  XMODEM 发送端引擎 —— 单元测试
//  验证方式：用一个**按规范独立实现**的接收端（本文件内）接发送端的字节流，
//  再把收到的数据与源文件逐字节比对；CRC 另用公开校验向量校准（"123456789" → 0x31C3）。
//  覆盖：128B(CRC) / 128B(校验和) / 1K / 丢块重传 / NAK 重传 / 1K 退回 128B /
//        超过重试上限 / 握手超时 / 对端 CAN / AbortSignal 取消 / EOT 重发 /
//        块号 255 回绕 / 末块补位
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import { XmodemSender, XmodemReceiver, crc16, checksum8, buildBlock, X } from "../build/xmodem.js";

/** 独立接收端：按 XMODEM 规范解析字节流并回 ACK/NAK；可注入丢包/NAK/首次 EOT 被拒 */
function makeReceiver(opts = {}) {
  const useCrc = opts.crc !== false;
  const out = [];            // 待回给对端的字节
  const chunks = [];         // 已成功接收的数据块
  const state = { blocks: 0, naks: 0, drops: 0, crcErrors: 0 };
  const maxBlock = opts.maxBlock || 1024;
  let frame = null;
  let expectSeq = 0;
  let sawEot = 0;
  let done = false;

  const send = (b) => out.push(b);
  send(useCrc ? X.CRC_CHAR : X.NAK);   // 握手由接收端发起

  function feed(byte) {
    if (done) return;
    // 只有在**块边界**上 0x04 才是 EOT；数据区里的 0x04 是普通字节
    if (!frame && byte === X.EOT) {
      sawEot++;
      if (opts.nakFirstEot && sawEot === 1) return send(X.NAK);
      done = true;
      if (opts.pingBeforeAck) send(X.CRC_CHAR);   // 接收端在等下一块/等 EOT 时会周期性 ping 'C'
      return send(X.ACK);
    }
    if (!frame) {
      if (byte === X.SOH || byte === X.STX) frame = { stx: byte === X.STX, bytes: [byte] };
      return;
    }
    frame.bytes.push(byte);
    const size = frame.stx ? 1024 : 128;
    const frameLen = 3 + size + (useCrc ? 2 : 1);
    if (frame.bytes.length < frameLen) return;
    const b = Buffer.from(frame.bytes);
    frame = null;
    if (size > maxBlock) {                       // 接收端不支持这个块长：整块丢掉并 NAK
      state.naks++;
      return send(X.NAK);
    }
    const seq = b[1];
    const invOk = (seq + b[2]) % 256 === 255;
    const payload = b.subarray(3, 3 + size);
    const sumOk = useCrc
      ? crc16(payload) === ((b[3 + size] << 8) | b[3 + size + 1])
      : checksum8(payload) === b[3 + size];
    const nth = expectSeq + 1;
    const seqOk = seq === nth % 256;
    if (!invOk || !sumOk || !seqOk || (opts.drop && opts.drop(nth)) || (opts.nak && opts.nak(nth))) {
      if (!sumOk) state.crcErrors++;
      if (opts.drop && opts.drop(nth)) state.drops++;
      state.naks++;
      return send(X.NAK);
    }
    state.blocks++;
    expectSeq = nth;
    chunks.push(payload);
    if (opts.pingBeforeAck) send(X.CRC_CHAR);   // 接收端在等下一块时会周期性 ping 'C'
    send(X.ACK);
  }

  return { feed, out, stats: state, bytes: () => Buffer.concat(chunks) };
}

/** 把发送端与接收端接成一条"链路"：写出去喂接收端，接收端的回应喂 read；无回应即超时 */
function makeLink(recvOpts = {}) {
  const recv = makeReceiver(recvOpts);
  const replies = [];
  const io = {
    write: async (buf) => {
      for (const b of buf) recv.feed(b);
      while (recv.out.length) replies.push(recv.out.shift());
    },
    // 读取时也要先把接收端产生的字节收进来（握手字节是在任何 write 之前就发出的）
    read: async () => {
      while (recv.out.length) replies.push(recv.out.shift());
      return replies.length ? Buffer.from([replies.shift()]) : Buffer.alloc(0);
    },
  };
  return { io, recv };
}

const bytesOf = (n, f) => Buffer.from(Array.from({ length: n }, (_, i) => f(i) & 0xff));

test("CRC-16/XMODEM：标准校验向量 + 块结构", () => {
  assert.equal(crc16(Buffer.from("123456789")), 0x31c3, "CRC-16/XMODEM 校验向量应为 0x31C3");
  assert.equal(checksum8(Buffer.from([0xff, 0x02])), 0x01, "8 位校验和");

  const payload = Buffer.alloc(128, 0x5a);
  const blk = buildBlock(7, payload, true);
  assert.equal(blk.length, 3 + 128 + 2, "128B + CRC 的块长应为 133");
  assert.equal(blk[0], X.SOH);
  assert.equal(blk[1], 7);
  assert.equal(blk[2], 0xf8, "块号反码 = 255-块号");
  assert.equal((blk[131] << 8) | blk[132], crc16(payload), "块尾应是 CRC16 大端");
  assert.equal(buildBlock(1, Buffer.alloc(1024), false)[0], X.STX, "1024B 用 STX 帧头");
});

test("XMODEM-CRC：128B 全量传输，接收端重组后与源文件逐字节一致", async () => {
  const src = bytesOf(1000, (i) => i * 7 + 3);
  const { io, recv } = makeLink({ crc: true });
  const res = await new XmodemSender(io, { mode: "auto", timeoutMs: 50 }).send(src);
  assert.equal(res.ok, true, "应成功：" + (res.error || ""));
  assert.equal(res.crc, true, "对端发 'C' → 走 CRC16");
  assert.equal(res.blockSize, 128);
  assert.equal(Buffer.compare(recv.bytes().subarray(0, src.length), src), 0, "重组数据应与源文件一致");
  assert.equal(recv.bytes().length % 128, 0, "最后一块按 128 字节对齐");
  assert.ok(recv.bytes().subarray(src.length).every((b) => b === 0x1a), "末块补位应为 0x1A");
});

test("XMODEM（校验和）：对端以 NAK 握手时自动退回 8 位校验和", async () => {
  const src = Buffer.from("hello-xmodem".repeat(20));
  const { io, recv } = makeLink({ crc: false });
  const res = await new XmodemSender(io, { mode: "auto", timeoutMs: 50 }).send(src);
  assert.equal(res.ok, true, "应成功：" + (res.error || ""));
  assert.equal(res.crc, false, "对端发 NAK → 走 8 位校验和");
  assert.equal(Buffer.compare(recv.bytes().subarray(0, src.length), src), 0);
});

test("XMODEM-1K：1024B 块 + 丢块重传后仍与源文件一致", async () => {
  const src = bytesOf(5000, (i) => i * 31);
  let dropped = false;
  const { io, recv } = makeLink({ crc: true, drop: (n) => (n === 3 && !dropped ? (dropped = true) : false) });
  const seen = [];
  const res = await new XmodemSender(io, { mode: "1k", timeoutMs: 50, onProgress: (p) => seen.push(p) }).send(src);
  assert.equal(res.ok, true, "应成功：" + (res.error || ""));
  assert.equal(res.blockSize, 1024, "1K 模式应用 1024 字节块");
  assert.ok(res.retries >= 1, "第 3 块被丢应触发重传，实际重传 " + res.retries);
  assert.equal(Buffer.compare(recv.bytes().subarray(0, src.length), src), 0, "重传后数据仍完整");
  assert.ok(seen.some((p) => p.phase === "sending" && p.totalBlocks > 1), "应上报分块进度");
});

test("1K 对端不接受时自动退回 128B（块号不变，数据不重不漏）", async () => {
  const src = bytesOf(3000, (i) => i * 13 + 5);
  const { io, recv } = makeLink({ crc: true, maxBlock: 128 });   // 只吃 128B 的接收端
  const res = await new XmodemSender(io, { mode: "1k", timeoutMs: 50 }).send(src);
  assert.equal(res.ok, true, "退回 128B 后应传完：" + (res.error || ""));
  assert.equal(res.blockSize, 128, "最终块长应退回 128");
  assert.equal(Buffer.compare(recv.bytes().subarray(0, src.length), src), 0, "退回过程不能重不能漏");
});

test("重试上限：对端始终 NAK 第 2 块 → 失败并指明是哪一块", async () => {
  const src = bytesOf(400, (i) => i);
  const { io } = makeLink({ crc: true, nak: (n) => n === 2 });
  const res = await new XmodemSender(io, { mode: "crc", timeoutMs: 50, maxRetries: 3 }).send(src);
  assert.equal(res.ok, false);
  assert.match(res.error || "", /第 2 块/, "错误里要指明块号，实际：" + res.error);
  assert.equal(res.retries, 3, "重传次数应等于上限");
});

test("握手超时：对端不发言 → 明确报错而不是死等", async () => {
  const io = { write: async () => {}, read: async () => Buffer.alloc(0) };
  const res = await new XmodemSender(io, { mode: "auto", handshakeTimeoutMs: 30, timeoutMs: 20 }).send(Buffer.from("x"));
  assert.equal(res.ok, false);
  assert.match(res.error || "", /没有发起握手/);
});

test("对端 CAN / AbortSignal 取消：都要能干净退出", async () => {
  const ioCan = { write: async () => {}, read: async () => Buffer.from([X.CAN]) };
  const r1 = await new XmodemSender(ioCan, { mode: "auto", handshakeTimeoutMs: 50 }).send(Buffer.from("x"));
  assert.equal(r1.ok, false);
  assert.match(r1.error || "", /CAN/);

  const src = bytesOf(2000, (i) => i);
  const { io } = makeLink({ crc: true });
  const ac = new AbortController();
  const res = await new XmodemSender(io, {
    mode: "auto", timeoutMs: 50, signal: ac.signal,
    onProgress: (p) => { if (p.block >= 2) ac.abort(); },
  }).send(src);
  assert.equal(res.ok, false);
  assert.match(res.error || "", /取消/);
});

test("EOT 被拒一次要重发；块号超过 255 要回绕且数据完整", async () => {
  const src = bytesOf(300 * 128, (i) => i * 3);
  const { io, recv } = makeLink({ crc: true, nakFirstEot: true });
  const res = await new XmodemSender(io, { mode: "crc", timeoutMs: 50 }).send(src);
  assert.equal(res.ok, true, "EOT 重发后应成功：" + (res.error || ""));
  assert.equal(recv.stats.blocks, 300, "300 块都要被接收（块号在 255 处回绕）");
  assert.equal(Buffer.compare(recv.bytes().subarray(0, src.length), src), 0, "回绕后数据仍完整");
  assert.ok(res.retries >= 1, "首次 EOT 被 NAK 应计一次重传");
});

test("一直等（maxRetries=0）：对端连拒 25 次也继续重试，最终仍传完", async () => {
  const src = bytesOf(300, (i) => i + 1);
  let naks = 0;
  const { io, recv } = makeLink({
    crc: true,
    nak: (n) => n === 1 && ++naks <= 25,        // 第 1 块先拒 25 次
  });
  const res = await new XmodemSender(io, { mode: "crc", timeoutMs: 20, maxRetries: 0 }).send(src);
  assert.equal(res.ok, true, "不限次数重试应最终成功：" + (res.error || ""));
  assert.ok(res.retries >= 25, "应记录到 25 次以上重传，实际 " + res.retries);
  assert.equal(Buffer.compare(recv.bytes().subarray(0, src.length), src), 0, "数据仍完整");
});

test("一直等（handshakeMs=0）：对端迟迟不发握手字符也要等到", async () => {
  let reads = 0;
  const io = {
    write: async () => {},
    read: async () => {
      reads++;
      if (reads < 40) return Buffer.alloc(0);          // 前 39 次什么都没有
      if (reads === 40) return Buffer.from([0x43]);    // 'C' → CRC 握手
      return Buffer.from([0x06]);                      // 之后一律 ACK
    },
  };
  const res = await new XmodemSender(io, { mode: "auto", handshakeTimeoutMs: 0, timeoutMs: 20 }).send(Buffer.from("hello"));
  assert.equal(res.ok, true, "一直等握手应成功：" + (res.error || ""));
  assert.equal(res.crc, true);
  assert.ok(reads >= 40, "应确实等待了多次空读，实际 " + reads);
});

test("一直等模式下取消要立刻生效（不能卡在无限等待里）", async () => {
  const io = { write: async () => {}, read: async () => Buffer.alloc(0) };   // 永远没回应
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const t0 = Date.now();
  const res = await new XmodemSender(io, { mode: "auto", handshakeTimeoutMs: 0, signal: ac.signal }).send(Buffer.from("x"));
  const dt = Date.now() - t0;
  assert.equal(res.ok, false);
  assert.match(res.error || "", /取消/);
  assert.ok(dt < 2000, `取消应立刻生效，实际 ${dt} ms`);
});

test("等 ACK 期间对端 ping 'C' 不能被当成应答（否则重传 → 对端收到重复块号 → CAN）", async () => {
  const src = bytesOf(900, (i) => i * 5 + 1);          // 8 块
  const { io, recv } = makeLink({ crc: true, pingBeforeAck: true });
  const res = await new XmodemSender(io, { mode: "crc", timeoutMs: 50 }).send(src);
  assert.equal(res.ok, true, "对端 ping 'C' 时仍应传完：" + (res.error || ""));
  assert.equal(res.retries, 0, "ping 'C' 不该触发任何重传，实际 " + res.retries);
  assert.equal(recv.stats.blocks, 8, "8 块都该被接收，实际 " + recv.stats.blocks);
  assert.equal(Buffer.compare(recv.bytes().subarray(0, src.length), src), 0, "数据应完整");
});

test("gapMs：每帧（含第 1 帧）写之前都插间隔，数据仍完整", async () => {
  const GAP = 100;
  const src = bytesOf(300, (i) => i + 7);                 // 3 块
  const { io, recv } = makeLink({ crc: true });
  const at = [];
  const counting = {
    write: async (buf) => { at.push(Date.now()); return io.write(buf); },
    read: io.read,
  };
  const t0 = Date.now();
  const res = await new XmodemSender(counting, { mode: "crc", timeoutMs: 50, gapMs: GAP }).send(src);
  assert.equal(res.ok, true, "应成功：" + (res.error || ""));
  assert.equal(at.length, 4, `3 块 + EOT = 4 帧，实际 ${at.length}`);
  let prev = t0;
  for (let i = 0; i < at.length; i++) {
    const dt = at[i] - prev;
    assert.ok(dt >= GAP - 20, `第 ${i + 1} 帧前应有 ≥${GAP - 20}ms 间隔（第 1 帧也算），实际 ${dt} ms`);
    prev = at[i];
  }
  assert.equal(Buffer.compare(recv.bytes().subarray(0, src.length), src), 0, "间隔不影响数据完整性");
});

test("gapMs=0（默认）不引入任何额外等待", async () => {
  const src = bytesOf(300, (i) => i);
  const { io } = makeLink({ crc: true });
  const t0 = Date.now();
  const res = await new XmodemSender(io, { mode: "crc", timeoutMs: 50 }).send(src);
  assert.equal(res.ok, true, "应成功：" + (res.error || ""));
  assert.ok(Date.now() - t0 < 200, `默认不该有帧间等待，实际 ${Date.now() - t0} ms`);
});

test("gapMs：间隔期间的取消要立刻生效（不能干等满一个间隔）", async () => {
  const GAP = 3000;                                       // 远大于断言阈值
  const io = { write: async () => {}, read: async () => Buffer.from([0x43]) };   // 'C' 之后不再应答
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 60);                       // 握手成功、正卡在第 1 帧的间隔里时取消
  const t0 = Date.now();
  const res = await new XmodemSender(io, { mode: "crc", timeoutMs: 50, gapMs: GAP, signal: ac.signal }).send(bytesOf(300, (i) => i));
  const dt = Date.now() - t0;
  assert.equal(res.ok, false, "取消后不该继续传");
  assert.match(res.error || "", /取消/);
  assert.ok(dt < 1000, `取消应立刻生效、不等满 ${GAP}ms 间隔，实际 ${dt} ms`);
});

// ============================================================================
//  XMODEM 接收端引擎测试
// ============================================================================

/** 发送端 ↔ 接收端直连：双向按字节排队，模拟串口字节流 */
function makeIoPair() {
  const q = { sender: [], receiver: [] };
  const waiters = { sender: null, receiver: null };
  const deliver = (side) => {
    if (waiters[side]) {
      const w = waiters[side];
      waiters[side] = null;
      w();
    }
  };
  const push = (side, buf) => {
    for (const b of buf) q[side].push(b);
    deliver(side);
  };
  const makeIo = (side, other) => ({
    write: async (buf) => { push(other, buf); },
    read: async (timeoutMs) => {
      if (q[side].length) return Buffer.from([q[side].shift()]);
      await new Promise((resolve) => {
        let done = false;
        const wake = () => {
          if (!done) { done = true; clearTimeout(t); resolve(); }
        };
        const t = setTimeout(() => {
          if (!done) { done = true; if (waiters[side] === wake) waiters[side] = null; resolve(); }
        }, Math.max(1, timeoutMs));
        waiters[side] = wake;
      });
      return q[side].length ? Buffer.from([q[side].shift()]) : Buffer.alloc(0);
    },
  });
  return { senderIo: makeIo("sender", "receiver"), receiverIo: makeIo("receiver", "sender") };
}

/** 给接收端喂脚本化字节流（按 64 字节分块读，模拟串口分包）；记录接收端发出的控制字节 */
function scriptedReceiverIo(script, signal) {
  const writes = [];
  let offset = 0;
  const io = {
    write: async (buf) => { for (const b of buf) writes.push(b); },
    read: (timeoutMs) => {
      if (offset < script.length) {
        const n = Math.min(64, script.length - offset);
        const chunk = script.subarray(offset, offset + n);
        offset += n;
        return Promise.resolve(chunk);
      }
      return new Promise((resolve) => {
        const done = () => { clearTimeout(t); if (signal) signal.removeEventListener("abort", done); resolve(Buffer.alloc(0)); };
        const t = setTimeout(done, Math.min(Math.max(1, timeoutMs), 20));
        if (signal) {
          if (signal.aborted) { clearTimeout(t); resolve(Buffer.alloc(0)); return; }
          signal.addEventListener("abort", done, { once: true });
        }
      });
    },
  };
  return { io, writes };
}

test("XMODEM 接收：与发送端直连（CRC 128B / 校验和 / 1K）内容逐字节一致", async () => {
  // ① CRC 128B
  {
    const src = bytesOf(300, (i) => (i * 7 + 3) & 0xff);
    const { senderIo, receiverIo } = makeIoPair();
    const [sres, rres] = await Promise.all([
      new XmodemSender(senderIo, { mode: "crc", timeoutMs: 200 }).send(src),
      new XmodemReceiver(receiverIo, { mode: "crc", timeoutMs: 200, handshakeTimeoutMs: 1000 }).receive(),
    ]);
    assert.equal(sres.ok, true, sres.error);
    assert.equal(rres.ok, true, rres.error);
    assert.equal(Buffer.compare(rres.data, src), 0, "CRC 接收内容应与源一致（末块补位应被去掉）");
    assert.equal(rres.crc, true);
    assert.equal(rres.receivedBytes, src.length);
  }
  // ② 8 位校验和
  {
    const src = bytesOf(200, (i) => i);
    const { senderIo, receiverIo } = makeIoPair();
    const [sres, rres] = await Promise.all([
      new XmodemSender(senderIo, { mode: "checksum", timeoutMs: 200 }).send(src),
      new XmodemReceiver(receiverIo, { mode: "checksum", timeoutMs: 200, handshakeTimeoutMs: 1000 }).receive(),
    ]);
    assert.equal(sres.ok, true, sres.error);
    assert.equal(rres.ok, true, rres.error);
    assert.equal(rres.crc, false);
    assert.equal(Buffer.compare(rres.data, src), 0, "校验和模式内容应一致");
  }
  // ③ 1K（STX 1024 字节块由帧头自动识别）
  {
    const src = bytesOf(3000, (i) => (i * 13) & 0xff);
    const { senderIo, receiverIo } = makeIoPair();
    const [sres, rres] = await Promise.all([
      new XmodemSender(senderIo, { mode: "1k", timeoutMs: 200 }).send(src),
      new XmodemReceiver(receiverIo, { mode: "crc", timeoutMs: 200, handshakeTimeoutMs: 1000 }).receive(),
    ]);
    assert.equal(sres.ok, true, sres.error);
    assert.equal(rres.ok, true, rres.error);
    assert.equal(rres.blocks, 3, "3000 字节按 1K 分 3 块");
    assert.equal(Buffer.compare(rres.data, src), 0, "1K 接收内容应一致");
  }
});

test("XMODEM 接收：坏块回 NAK 触发重传，最终数据完整", async () => {
  const src = bytesOf(300, (i) => (i * 5 + 1) & 0xff);
  const { senderIo, receiverIo } = makeIoPair();
  let corrupted = false;
  const origWrite = senderIo.write;
  senderIo.write = async (buf) => {
    if (!corrupted && buf.length > 10 && (buf[0] === X.SOH || buf[0] === X.STX)) {
      corrupted = true;
      const bad = Buffer.from(buf);
      bad[bad.length - 1] ^= 0xff; // 破坏 CRC → 接收端应回 NAK
      return origWrite(bad);
    }
    return origWrite(buf);
  };
  const [sres, rres] = await Promise.all([
    new XmodemSender(senderIo, { mode: "crc", timeoutMs: 200 }).send(src),
    new XmodemReceiver(receiverIo, { mode: "crc", timeoutMs: 200, handshakeTimeoutMs: 1000 }).receive(),
  ]);
  assert.equal(sres.ok, true, sres.error);
  assert.equal(rres.ok, true, rres.error);
  assert.ok(rres.retries >= 1, "应至少发生一次 NAK 重传");
  assert.ok(sres.retries >= 1, "发送端应重传过");
  assert.equal(Buffer.compare(rres.data, src), 0);
});

test("XMODEM 接收：重复块（ACK 丢失）只写入一次；校验和模式握手发 NAK", async () => {
  const payload = Buffer.alloc(128, 0x42);
  const frame = buildBlock(1, payload, false);
  const script = Buffer.concat([frame, frame, Buffer.from([X.EOT])]);
  const { io, writes } = scriptedReceiverIo(script);
  const res = await new XmodemReceiver(io, { mode: "checksum", timeoutMs: 60, handshakeTimeoutMs: 300 }).receive();
  assert.equal(res.ok, true, res.error);
  assert.equal(res.crc, false);
  assert.equal(res.blocks, 1, "重复块不应重复计入");
  assert.equal(Buffer.compare(res.data, payload), 0, "重复块内容只保留一份");
  assert.equal(writes[0], X.NAK, "校验和模式应发 NAK 握手");
  assert.ok(writes.filter((b) => b === X.ACK).length >= 3, "两块重复帧与 EOT 都应回 ACK");
});

test("XMODEM 接收：坏块脚本回 NAK 后重试成功；块号 255→0 回绕正确", async () => {
  // 坏块 + 好块
  const payload = Buffer.alloc(128, 0x33);
  const badFrame = Buffer.from(buildBlock(1, payload, true));
  badFrame[badFrame.length - 1] ^= 0xff;
  const goodFrame = buildBlock(1, payload, true);
  {
    const { io, writes } = scriptedReceiverIo(Buffer.concat([badFrame, goodFrame, Buffer.from([X.EOT])]));
    const res = await new XmodemReceiver(io, { mode: "crc", timeoutMs: 60, handshakeTimeoutMs: 300 }).receive();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.retries, 1);
    assert.equal(Buffer.compare(res.data, payload), 0);
    assert.ok(writes.includes(X.NAK), "校验失败应回 NAK");
  }
  // 块号 1..255 → 0 → 1 回绕（257 块）
  {
    const frames = [];
    const chunks = [];
    for (let i = 0; i < 257; i++) {
      const seq = (i + 1) & 0xff; // 1..255, 0, 1
      const byte = (i & 0xff) === 0x1a ? 0x20 : (i & 0xff);
      const chunk = Buffer.alloc(128, byte);
      chunks.push(chunk);
      frames.push(buildBlock(seq, chunk, true));
    }
    frames.push(Buffer.from([X.EOT]));
    const { io } = scriptedReceiverIo(Buffer.concat(frames));
    const res = await new XmodemReceiver(io, { mode: "crc", timeoutMs: 60, handshakeTimeoutMs: 300 }).receive();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.blocks, 257);
    assert.equal(Buffer.compare(res.data, Buffer.concat(chunks)), 0, "回绕后数据应完整");
  }
});

test("XMODEM 接收：握手超时与取消都能干净退出", async () => {
  // 握手超时（对端一直不发言）
  {
    const io = {
      write: async () => {},
      read: (timeoutMs) => new Promise((resolve) => setTimeout(() => resolve(Buffer.alloc(0)), Math.min(timeoutMs, 10))),
    };
    const t0 = Date.now();
    const res = await new XmodemReceiver(io, { mode: "crc", timeoutMs: 20, handshakeTimeoutMs: 80 }).receive();
    assert.equal(res.ok, false);
    assert.match(res.error || "", /握手超时/);
    assert.ok(Date.now() - t0 < 500);
  }
  // 取消：卡在等待数据时 abort 要立刻结束
  {
    const ac = new AbortController();
    const io = {
      write: async () => {},
      read: () => new Promise((resolve) => {
        if (ac.signal.aborted) return resolve(Buffer.alloc(0));
        ac.signal.addEventListener("abort", () => resolve(Buffer.alloc(0)), { once: true });
      }),
    };
    const p = new XmodemReceiver(io, { mode: "crc", timeoutMs: 5000, handshakeTimeoutMs: 5000, signal: ac.signal }).receive();
    setTimeout(() => ac.abort(), 30);
    const t0 = Date.now();
    const res = await p;
    assert.equal(res.ok, false);
    assert.match(res.error || "", /取消/);
    assert.ok(Date.now() - t0 < 500, "取消应立刻生效");
  }
});
