import type { Chunk, BufferStats, ReadResult } from "./types.js";

// ============================================================================
// 环形缓冲区 - 使用头索引避免 shift() O(n) 性能问题
// 容量（totalBytes）与读取游标（agentReadOffset / getSince 的 offset）统一按 UTF-8 字节计
// 每块记录绝对起始偏移 start，getSince 用二分定位起始块，只需对起始块做一次字节切分
// ============================================================================

export class RingBuffer {
  /** 数据块存储（永不从头部删除，仅移动 head 指针） */
  private chunks: Chunk[] = [];
  /** 第一个有效数据块的索引 */
  private head = 0;
  /** 缓冲区总字节数（UTF-8） */
  totalBytes = 0;
  /** Agent 读取游标（UTF-8 字节偏移，相对当前保留区起点） */
  agentReadOffset = 0;
  /** 被裁剪掉的历史字节数：绝对偏移 = baseOffset + 相对偏移（clear 时归零） */
  private baseOffset = 0;
  /** 已追加数据的绝对结束偏移（恒有 endOffset - baseOffset === totalBytes） */
  private endOffset = 0;
  /** 缓冲区最大容量（字节） */
  private maxSize: number;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  /** 追加数据到缓冲区 */
  append(text: string): void {
    if (!text) return;

    const bytes = Buffer.byteLength(text, "utf-8");
    const chunk: Chunk = {
      timestamp: Date.now(),
      data: text,
      bytes,
      start: this.endOffset,
    };
    this.chunks.push(chunk);
    this.endOffset += bytes;
    this.totalBytes += bytes;

    // 超过最大容量时从头裁剪（移动 head 指针）
    while (this.totalBytes > this.maxSize) {
      const removed = this.chunks[this.head];
      if (!removed) break;
      this.totalBytes -= removed.bytes;
      this.baseOffset += removed.bytes;
      if (this.agentReadOffset > 0) {
        this.agentReadOffset = Math.max(0, this.agentReadOffset - removed.bytes);
      }
      this.head++;

      // 定期压缩：当 head 超过阈值时真正清除已移除的块
      if (this.head > 500) {
        this.chunks = this.chunks.slice(this.head);
        this.head = 0;
      }
    }
  }

  /** 获取从指定字节偏移量开始的所有数据（offset 与 newOffset 均为 UTF-8 字节） */
  getSince(offset: number): ReadResult {
    const target = this.baseOffset + Math.max(0, offset);
    const chunks = this.chunks;

    // 二分查找首个「结束位置 > target」的有效块（chunks 按 start 单调递增；[0, head) 已裁剪）
    let lo = this.head;
    let hi = chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const c = chunks[mid];
      if (c.start + c.bytes > target) hi = mid;
      else lo = mid + 1;
    }

    const parts: string[] = [];
    for (let i = lo; i < chunks.length; i++) {
      const c = chunks[i];
      if (i === lo && target > c.start) {
        // 只有起始块可能需要按字节截断：偏移落在多字节字符中间时跳到下一个完整字符，不产替换符
        const buf = Buffer.from(c.data, "utf-8");
        let skip = target - c.start;
        while (skip < buf.length && (buf[skip] & 0xc0) === 0x80) skip++;
        parts.push(buf.subarray(skip).toString("utf-8"));
      } else {
        // 后续块（以及从块边界开始的起始块）直接复用已解码文本，无需重新编码
        parts.push(c.data);
      }
    }

    return { text: parts.join(""), newOffset: this.totalBytes };
  }

  /** 获取全部数据（不更新偏移） */
  getAll(): string {
    const parts: string[] = [];
    for (let i = this.head; i < this.chunks.length; i++) {
      parts.push(this.chunks[i].data);
    }
    return parts.join("");
  }

  /** 获取缓冲区统计信息 */
  getStats(): BufferStats {
    return {
      totalBytes: this.totalBytes,
      chunkCount: this.chunks.length - this.head,
      bufferMaxSize: this.maxSize,
    };
  }

  /** 清空缓冲区 */
  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.baseOffset = 0;
    this.endOffset = 0;
    this.totalBytes = 0;
    this.agentReadOffset = 0;
  }
}
