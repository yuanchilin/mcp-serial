// ============================================================================
//  重复拒绝日志限流 —— 单元测试
//  背景：页面在串口未打开时按固定间隔重试（WS 每 1.5s / SSE 每 2s），
//        服务端逐条 console.error 会把日志刷爆（重启后那段时间尤其明显）。
//  覆盖：首次立刻打印 / 窗口内静默并计数 / 窗口末补汇总 / 不同原因互不压制 /
//        窗口结束重新计数 / windowMs=0 恢复逐条
// ============================================================================
import test from "node:test";
import assert from "node:assert/strict";
import { createThrottledLogger, rejectLogWindowMs } from "../build/log-throttle.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("首次立刻打印；窗口内重复只计数；窗口末补一行汇总", async () => {
  const lines = [];
  const log = createThrottledLogger({ windowMs: 60, sink: (l) => lines.push(l) });
  log("[WebServer] WS 拒绝连接", "串口 COM8 未打开（当前没有已打开的串口）");
  assert.equal(lines.length, 1, "首次应立刻打印");
  for (let i = 0; i < 9; i++) log("[WebServer] WS 拒绝连接", "串口 COM8 未打开（当前没有已打开的串口）");
  assert.equal(lines.length, 1, "窗口内其余应被静默");
  await sleep(95);
  assert.equal(lines.length, 2, "窗口结束应补一行汇总");
  assert.match(lines[1], /另有 9 次/, "汇总要带被压掉的次数，实际：" + lines[1]);
});

test("不同原因各算各的，互不压制", async () => {
  const lines = [];
  const log = createThrottledLogger({ windowMs: 60, sink: (l) => lines.push(l) });
  log("P", "A");
  log("P", "B");
  log("P", "A");
  log("P", "B");
  assert.deepEqual(lines, ["P: A", "P: B"], "两种原因都应各自立刻打印一次");
  await sleep(95);
  assert.equal(lines.length, 4, "窗口末两种原因各补一行汇总：" + JSON.stringify(lines));
  assert.match(lines[2], /^P: 同类拒绝另有 1 次.*: A$/);
  assert.match(lines[3], /^P: 同类拒绝另有 1 次.*: B$/);
});

test("窗口结束后重新计数（不会把很久以前的次数一直累加）", async () => {
  const lines = [];
  const log = createThrottledLogger({ windowMs: 50, sink: (l) => lines.push(l) });
  log("P", "A");                 // 立刻
  log("P", "A");                 // 压掉 1 次
  await sleep(80);               // 窗口末：补一行"另有 1 次"
  log("P", "A");                 // 新窗口：立刻
  await sleep(80);               // 本窗口没被压过 → 不该再补汇总
  assert.equal(lines.length, 3, "实际：" + JSON.stringify(lines));
  assert.match(lines[1], /另有 1 次/);
});

test("windowMs=0：恢复逐条打印（排障用）", () => {
  const lines = [];
  const log = createThrottledLogger({ windowMs: 0, sink: (l) => lines.push(l) });
  for (let i = 0; i < 5; i++) log("P", "A");
  assert.equal(lines.length, 5, "windowMs=0 应逐条打印");
});

test("SERIAL_REJECT_LOG_MS：没设 / 空串 / 非法值都按默认；0 才是逐条", () => {
  assert.equal(rejectLogWindowMs({}), 30000, "没设置 → 默认 30s");
  assert.equal(rejectLogWindowMs({ SERIAL_REJECT_LOG_MS: "" }), 30000, "空串不能当 0（否则静默关掉限流）");
  assert.equal(rejectLogWindowMs({ SERIAL_REJECT_LOG_MS: "   " }), 30000, "纯空白同理");
  assert.equal(rejectLogWindowMs({ SERIAL_REJECT_LOG_MS: "abc" }), 30000, "非法值 → 默认");
  assert.equal(rejectLogWindowMs({ SERIAL_REJECT_LOG_MS: "-5" }), 30000, "负数 → 默认");
  assert.equal(rejectLogWindowMs({ SERIAL_REJECT_LOG_MS: "0" }), 0, "0 = 逐条打印");
  assert.equal(rejectLogWindowMs({ SERIAL_REJECT_LOG_MS: "1500" }), 1500, "正常值原样返回");
});
