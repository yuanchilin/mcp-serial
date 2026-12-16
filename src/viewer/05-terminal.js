// ============================ 清屏 / 复制 / 保存 ============================
/** 没内容可复制/保存时就把按钮置灰（同"发送按钮"一类：不让按钮假装可用） */
function updateLogUI(view){
  const v = (view && view !== cur) ? null : (view || cur);
  if (!v) return;
  const hasText = !!(v.log && v.log.trim());
  const hasSel = !!(v.term && v.term.getSelection && v.term.getSelection());
  const has = hasText || hasSel;
  const c = $('copyBtn'), s = $('saveBtn');
  if (c){
    c.disabled = !has;
    c.title = has ? '复制选中内容（没有选中时复制最近输出）' : '暂无可复制的内容（终端还没有输出，或刚清过屏）';
  }
  if (s){
    s.disabled = !has;
    s.title = has ? '把本地缓存的输出保存为 .txt' : '暂无可保存的内容（终端还没有输出，或刚清过屏）';
  }
}
function clearScreen(){
  if (cur.term){
    // xterm 的 clear() 只清回滚区、"光标所在行"会保留，所以必须再显式清屏 + 光标归位：
    //   \x1b[2J 清屏、\x1b[3J 清回滚区、\x1b[H 光标回左上角
    cur.term.clear();
    cur.term.write('\x1b[2J\x1b[3J\x1b[H');
  }
  cur.log = '';
  updateLogUI(cur);
  toast('已清屏（服务端缓冲区未动）', 'ok');
}
/** 按需把服务端环形缓冲区里的历史补到终端：新窗口默认是空的，这是唯一的"倒回历史"入口 */
function loadHistory(){
  const v = cur;
  if (!v || !v.connected){ toast('请先连接串口', 'warn'); return; }
  const before = v.log.length;
  v.term.write('\r\n\x1b[36m===== 载入服务端缓冲历史 =====\x1b[0m\r\n');
  // 显式关掉再建：connectWS 有"端口没变就不重建"的幂等守卫（防自激重连），
  // 不先关掉的话这条带 replay 的连接根本建不起来。
  closeWS(v);
  connectWS(v, true, { replay: true });   // 只有这一次连接会让服务端补发历史
  toast('正在载入服务端缓冲区历史…', 'info', 1800);
  setTimeout(() => {
    const got = Math.max(0, v.log.length - before);
    toast(got ? ('已载入约 ' + fmtBytes(got) + ' 历史（附在当前内容之后）')
              : '服务端缓冲区里没有可载入的历史', got ? 'ok' : 'warn', got ? 4000 : 3000);
  }, 1200);
}
async function copyText(){
  let s = (cur.term && cur.term.getSelection()) || '';
  const fromSelection = !!s;
  if (!s) s = cur.log.slice(-(1 << 15));
  if (!s){ toast('没有可复制的内容', 'warn'); return; }
  let ok = false;
  try{
    if (navigator.clipboard && navigator.clipboard.writeText){
      await navigator.clipboard.writeText(s); ok = true;
    }
  }catch(_){ ok = false; }
  if (!ok){
    // http 局域网下 clipboard API 不可用，退回 execCommand
    try{
      const ta = document.createElement('textarea');
      ta.value = s; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    }catch(_){ ok = false; }
  }
  if (ok) toast((fromSelection ? '已复制选中内容' : '已复制最近输出') + '（' + s.length + ' 字符）', 'ok');
  else toast('复制失败：浏览器拒绝了剪贴板访问', 'err', 3500);
}
function saveText(){
  if (!cur.log){ toast('没有可保存的内容', 'warn'); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([cur.log], { type:'text/plain' }));
  a.download = 'serial-' + new Date().toISOString().slice(0, 19).replace(/[:]/g, '-') + '.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('已保存 ' + cur.log.length + ' 字符', 'ok');
}

// ============================ 固件文件体检（bin / Intel HEX / Motorola SREC） ============================
// 只做"只读识别 + 提示"，不改发送路径：serial_send_file 依旧是原始字节直写。
const FW_MAX_PARSE = 8 * 1024 * 1024;   // 超过只做头部判定（几 MB 文本全量解析会明显卡界面）

/** 合并地址区间（相邻/重叠并起来），顺带数出空洞 */
function mergeRanges(list){
  const out = [];
  for (const r of list.slice().sort((a, b) => a.start - b.start)){
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ start: r.start, end: r.end });
  }
  const gaps = [];
  for (let i = 1; i < out.length; i++) gaps.push({ start: out[i - 1].end, end: out[i].start });
  return { ranges: out, gaps };
}
/** 头部嗅探：`:` 开头 → Intel HEX；`S<数字><两位长度>` → SREC；不可打印字节多 → bin */
function sniffFirmware(head){
  const s = String(head || '').replace(/^\uFEFF/, '').replace(/^[\s\r\n]+/, '');
  if (!s.trim()) return 'empty';
  if (s[0] === ':') return 'hex';
  if (/^S[0-9][0-9A-Fa-f]{2}$/.test(s.slice(0, 4))) return 'srec';
  let printable = 0;
  const n = Math.min(256, s.length);
  for (let i = 0; i < n; i++){
    const c = s.charCodeAt(i);
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c !== 0xFFFD)) printable++;
  }
  return printable / Math.max(n, 1) > 0.9 ? 'text' : 'bin';
}
/** Intel HEX：校验和（各位相加 ≡ 0 mod 256）、记录类型 00–05、扩展地址拼 32 位 */
function analyzeHexText(text){
  const ranges = [], errors = [], warnings = [];
  const lines = text.split(/\r?\n/);
  let base = 0, bytes = 0, entry = null, records = 0, sawEof = false;
  for (let i = 0; i < lines.length; i++){
    const raw = lines[i].trim();
    if (!raw) continue;
    const no = i + 1;
    if (raw[0] !== ':'){ errors.push('第 ' + no + ' 行不是以 : 开头'); continue; }
    const hx = raw.slice(1);
    if (hx.length % 2 || !/^[0-9A-Fa-f]+$/.test(hx)){ errors.push('第 ' + no + ' 行不是合法十六进制'); continue; }
    const b = [];
    for (let k = 0; k < hx.length; k += 2) b.push(parseInt(hx.substr(k, 2), 16));
    const len = b[0], type = b[3];
    if (b.length !== len + 5){ errors.push('第 ' + no + ' 行长度字段与实际字节数不符'); continue; }
    let sum = 0; for (const x of b) sum = (sum + x) & 0xff;
    if (sum !== 0){ errors.push('第 ' + no + ' 行校验和错误'); continue; }
    const addr = (b[1] << 8) | b[2];
    const data = b.slice(4, 4 + len);
    if (type === 0x00){
      records++; bytes += len;
      if (len) ranges.push({ start: (base + addr) >>> 0, end: (base + addr + len) >>> 0 });
      else warnings.push('第 ' + no + ' 行是空数据记录');
    }else if (type === 0x01){ sawEof = true; }
    else if (type === 0x02){ base = ((((b[4] << 8) | b[5]) * 16)) >>> 0; }
    else if (type === 0x03){ entry = (((((b[4] << 8) | b[5]) << 4) + ((b[6] << 8) | b[7])) >>> 0); }
    else if (type === 0x04){ base = ((((b[4] << 8) | b[5]) * 0x10000)) >>> 0; }
    else if (type === 0x05){ entry = (((((b[4] << 8) | b[5]) << 16) | ((b[6] << 8) | b[7])) >>> 0); }
    else warnings.push('第 ' + no + ' 行记录类型 ' + type + ' 不常见');
  }
  if (!records) errors.push('没有任何数据记录');
  if (records && !sawEof) warnings.push('缺少文件结束记录（:00000001FF）');
  return { bytes, entry, records, errors, warnings, ranges, addrWidth: null };
}
/** Motorola SREC：LL = 地址字节 + 数据 + 校验；S1/S2/S3 地址宽度；S7/S8/S9 入口 */
function analyzeSrecText(text){
  const ranges = [], errors = [], warnings = [];
  const lines = text.split(/\r?\n/);
  let bytes = 0, entry = null, records = 0, addrWidth = null, declared = null, sawEnd = false;
  for (let i = 0; i < lines.length; i++){
    const raw = lines[i].trim();
    if (!raw) continue;
    const no = i + 1;
    if (raw[0] !== 'S'){ errors.push('第 ' + no + ' 行不是以 S 开头'); continue; }
    const t = raw[1];
    if (!/[0-9]/.test(t)){ errors.push('第 ' + no + ' 行记录类型非法（S' + t + '）'); continue; }
    if (t === '4'){ errors.push('第 ' + no + ' 行是保留类型 S4'); continue; }
    const body = raw.slice(2);
    if (!body.length || body.length % 2 || !/^[0-9A-Fa-f]+$/.test(body)){ errors.push('第 ' + no + ' 行不是合法十六进制'); continue; }
    const b = [];
    for (let k = 0; k < body.length; k += 2) b.push(parseInt(body.substr(k, 2), 16));
    if (b.length !== b[0] + 1){ errors.push('第 ' + no + ' 行长度字段与实际字节数不符'); continue; }
    let sum = 0; for (let k = 0; k < b.length - 1; k++) sum += b[k];
    if (((~sum) & 0xff) !== b[b.length - 1]){ errors.push('第 ' + no + ' 行校验和错误'); continue; }
    const aLen = (t === '1' || t === '5' || t === '9') ? 2 : (t === '2' || t === '6' || t === '8') ? 3 : 4;
    let addr = 0;
    for (let k = 1; k < 1 + aLen; k++) addr = ((addr * 256) + b[k]) >>> 0;
    const data = b.slice(1 + aLen, b.length - 1);
    if (t === '1' || t === '2' || t === '3'){
      records++;
      const w = aLen * 8;
      if (addrWidth === null) addrWidth = w;
      else if (addrWidth !== w) warnings.push('地址宽度混用（既有 ' + addrWidth + ' 位、也有 ' + w + ' 位地址）');
      bytes += data.length;
      if (data.length) ranges.push({ start: addr, end: (addr + data.length) >>> 0 });
      else warnings.push('第 ' + no + ' 行是空数据记录');
    }else if (t === '5' || t === '6'){ declared = addr; }
    else if (t === '7' || t === '8' || t === '9'){ entry = addr; sawEnd = true; }
    // S0 是文件头（厂商/文件名），忽略
  }
  if (!records) errors.push('没有任何数据记录');
  if (records && !sawEnd) warnings.push('缺少结束记录（S7/S8/S9）');
  if (declared !== null && declared !== records) warnings.push('计数记录写 ' + declared + ' 条，实际 ' + records + ' 条数据记录');
  return { bytes, entry, records, errors, warnings, ranges, addrWidth };
}
function fmtHexAddr(n){ return '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0'); }
/** 文本 → 报告（纯函数，测试直接喂字符串；不碰 DOM） */
function inspectFirmwareText(text){
  const kind = sniffFirmware(String(text).slice(0, 4096));
  if (kind !== 'hex' && kind !== 'srec'){
    return { kind, bytes: null, entry: null, records: null, errors: [], warnings: [], ranges: [], gaps: [], addrWidth: null };
  }
  const raw = kind === 'hex' ? analyzeHexText(text) : analyzeSrecText(text);
  const m = mergeRanges(raw.ranges);
  return Object.assign({ kind, parsed: true }, raw, { ranges: m.ranges, gaps: m.gaps });
}
/** 文件 → 报告：bin 只看大小；文本格式且 ≤8 MB 才全量解析 */
function inspectFile(file){
  return new Promise(resolve => {
    const bin = (kind) => resolve({ kind, name: file.name, size: file.size, bytes: kind === 'empty' ? 0 : file.size,
      entry: null, records: null, errors: [], warnings: [], ranges: [], gaps: [], addrWidth: null });
    try{
      const fr = new FileReader();
      fr.onerror = () => bin('bin');
      fr.onload = () => {
        const kind = sniffFirmware(String(fr.result || ''));
        if (kind !== 'hex' && kind !== 'srec') return bin(kind);
        if (file.size > FW_MAX_PARSE){
          return resolve({ kind, name: file.name, size: file.size, bytes: null, entry: null, records: null,
            errors: [], addrWidth: null, ranges: [], gaps: [],
            warnings: ['文件超过 ' + Math.round(FW_MAX_PARSE / 1048576) + ' MB，只做了头部判定（未做完整地址/校验检查）'] });
        }
        const fr2 = new FileReader();
        fr2.onerror = () => bin('bin');
        fr2.onload = () => {
          const rep = inspectFirmwareText(String(fr2.result || ''));
          rep.name = file.name; rep.size = file.size;
          resolve(rep);
        };
        fr2.readAsText(file);
      };
      fr.readAsText(file.slice(0, 4096));
    }catch(_){ bin('bin'); }
  });
}
/** 把体检结果画到侧栏（严重错误红、告警黄、正常绿） */
let lastFirmwareReport = null;
function renderFirmwareInfo(rep){
  lastFirmwareReport = rep;
  const el = $('fwInfo');
  if (!rep){ el.hidden = true; el.textContent = ''; return; }
  const kindLabel = rep.kind === 'hex' ? 'Intel HEX'
    : rep.kind === 'srec' ? ('Motorola SREC' + (rep.addrWidth ? '（S' + (rep.addrWidth === 16 ? 1 : rep.addrWidth === 24 ? 2 : 3) + ' · ' + rep.addrWidth + ' 位地址）' : ''))
    : rep.kind === 'bin' ? '裸二进制'
    : rep.kind === 'empty' ? '空文件' : '文本（不是 HEX/SREC）';
  const parts = [kindLabel];
  if (rep.bytes !== null && rep.bytes !== undefined){
    parts.push(fmtBytes(rep.bytes) + ' 数据');
  }
  if (rep.records) parts.push(rep.records + ' 条记录');
  if (rep.ranges && rep.ranges.length){
    const first = rep.ranges[0], last = rep.ranges[rep.ranges.length - 1];
    parts.push('地址 ' + fmtHexAddr(first.start) + '–' + fmtHexAddr(last.end) + ' · ' + rep.ranges.length + ' 段');
  }
  if (rep.entry !== null && rep.entry !== undefined) parts.push('入口 ' + fmtHexAddr(rep.entry));
  const hasErr = !!(rep.errors && rep.errors.length);
  if (hasErr) parts.push('校验/格式错误 ' + rep.errors.length + ' 处');
  else if (rep.kind === 'hex' || rep.kind === 'srec') parts.push('校验通过');

  const lines = [(rep.name || '文件') + ' · ' + parts.join(' · ')];
  if (hasErr){
    lines.push(rep.errors.slice(0, 3).join('；') + (rep.errors.length > 3 ? '（还有 ' + (rep.errors.length - 3) + ' 处）' : ''));
  }
  if (rep.gaps && rep.gaps.length){
    lines.push('⚠ 地址不连续：' + rep.gaps.length + ' 处空洞，首个 ' + fmtHexAddr(rep.gaps[0].start) + '–' + fmtHexAddr(rep.gaps[0].end));
  }
  for (const w of (rep.warnings || []).slice(0, 3)) lines.push('⚠ ' + w);
  if (rep.kind === 'bin') lines.push('不含地址信息 —— 烧写地址由板子 / bootloader 决定');
  if (rep.kind === 'hex' || rep.kind === 'srec') lines.push('文本记录格式：对端 bootloader 逐行解析，建议块间延时 10–50 ms 并留观察时间');
  if (rep.kind === 'text') lines.push('既不是 Intel HEX 也不是 SREC，将按原始字节原样发送');

  el.className = 'fw-info ' + (hasErr ? 'err' : ((rep.warnings && rep.warnings.length) || (rep.gaps && rep.gaps.length) ? 'warn' : 'ok'));
  el.textContent = lines.join('\n');
  el.hidden = false;
  // 提示块在侧栏靠下的"发送文件"区：窄屏抽屉或侧栏滚动时可能看不见 → 滚到可见 + 发一条摘要 toast
  try{ el.scrollIntoView({ block: 'nearest' }); }catch(_){}
  const brief = [rep.name || '文件', kindLabel];
  if (rep.bytes !== null && rep.bytes !== undefined) brief.push(fmtBytes(rep.bytes) + ' 数据');
  if (rep.ranges && rep.ranges.length) brief.push(rep.ranges.length + ' 段');
  if (hasErr) brief.push('✖ ' + rep.errors.length + ' 处校验/格式错误');
  else if ((rep.gaps && rep.gaps.length) || (rep.warnings && rep.warnings.length)) brief.push('⚠ 有告警（见侧栏）');
  else if (rep.kind === 'hex' || rep.kind === 'srec') brief.push('校验通过');
  toast(brief.join(' · '), hasErr ? 'err' : ((rep.gaps && rep.gaps.length) || (rep.warnings && rep.warnings.length)) ? 'warn' : 'ok', hasErr ? 6000 : 4200);
}

/** 轻量确认框（不用 window.confirm：无样式、会阻塞页面、且无法被自动化脚本点击） */
let cfResolve = null;
function askConfirm(title, yesLabel, noLabel, detail){
  return new Promise(resolve => {
    cfResolve = resolve;
    $('cfTitle').textContent = title;
    $('cfMsg').textContent = detail || '';
    $('cfYes').textContent = yesLabel || '确定';
    $('cfNo').textContent = noLabel || '取消';
    $('ctrlOverlay').classList.add('open');
    $('confirmBox').classList.add('open');
    $('cfYes').focus();
  });
}
function cfAnswer(v){
  $('confirmBox').classList.remove('open');
  if (!$('ctrlDialog').classList.contains('open')) $('ctrlOverlay').classList.remove('open');
  const r = cfResolve; cfResolve = null;
  if (r) r(!!v);
}

