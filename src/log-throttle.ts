// ============================================================================
//  重复拒绝日志限流
//
//  背景：串口没打开（或对端不可见）时，页面/客户端会按固定间隔重试 —— 页面是
//  WS 每 1.5s、SSE 每 2s 各一次；服务端若逐条 console.error，几分钟就是上千行，
//  真正的故障反而被淹没（实测：重启后串口还没打开的那段时间，两个页面把日志刷屏）。
//
//  策略：同一 (prefix, detail) 首次**立刻**打印（故障第一时间可见）；静默窗口内
//  其余只计数不打印；窗口结束时若有被压掉的，补一行汇总（含次数），随后该 key
//  重新开始计时。不同原因各算各的，互不影响。
//
//  窗口默认 30s，可用 SERIAL_REJECT_LOG_MS 调整；`0` = 恢复逐条打印（排障用）。
// ============================================================================

export interface ThrottledLoggerOptions {
  /** 静默窗口（毫秒）；`<= 0` 表示不限流，逐条打印 */
  windowMs?: number;
  /** 输出函数（默认 console.error）；测试可注入 */
  sink?: (line: string) => void;
}

/**
 * 读环境变量 `SERIAL_REJECT_LOG_MS` 得到静默窗口：
 * 未设置 / 空串 / 非法值 → 默认 30s；`0` → 逐条打印（排障用）。
 * 注意**空串不能当 0 用**（`Number("") === 0` 会静默把限流关掉）。
 */
export function rejectLogWindowMs(env: NodeJS.ProcessEnv = process.env, dflt = 30000): number {
  const raw = (env.SERIAL_REJECT_LOG_MS ?? "").trim();
  if (raw === "") return dflt;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
}

/** 造一个限流日志器：`log(prefix, detail)` —— 首次立刻打，窗口内压掉，窗口末补汇总 */
export function createThrottledLogger(opts: ThrottledLoggerOptions = {}): (prefix: string, detail: string) => void {
  const windowMs = opts.windowMs ?? 30000;
  const sink = opts.sink ?? ((line: string) => console.error(line));
  const state = new Map<string, { n: number }>();

  return (prefix: string, detail: string): void => {
    const line = `${prefix}: ${detail}`;
    if (!(windowMs > 0)) {
      sink(line);
      return;
    }
    const key = `${prefix}\u0000${detail}`;
    const cur = state.get(key);
    if (cur) {
      cur.n++;
      return;
    }
    sink(line);
    const st = { n: 0 };
    const timer = setTimeout(() => {
      state.delete(key);
      if (st.n > 0) {
        sink(`${prefix}: 同类拒绝另有 ${st.n} 次（${Math.round(windowMs / 1000)}s 内已静默）: ${detail}`);
      }
    }, windowMs);
    timer.unref?.();
    state.set(key, st);
  };
}
