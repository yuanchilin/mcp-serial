'use strict';

// ============================ 基础工具 ============================
const $ = (id) => document.getElementById(id);
function genId(){return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,c=>{let r=Math.random()*16|0;return(c==='x'?r:r&0x3|0x8).toString(16)})}
const CID = sessionStorage.getItem('xtermCid') || (sessionStorage.setItem('xtermCid', genId()), sessionStorage.getItem('xtermCid'));
const B = window.location.origin;
// 认证凭据走 HttpOnly 会话 Cookie（同源 fetch / EventSource / WebSocket 自动携带）；
// 页面 URL 若带 ?token= / ?session=，服务端已 302 换取 Cookie 并去掉 URL 里的凭据，前端不再拼接。
function tk(u){
  return u;
}
function fmtBytes(n){
  if (!n) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}
function fmtDur(ms){
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60;
  return h ? h + ' h ' + m + ' m' : (m ? m + ' m ' + ss + ' s' : ss + ' s');
}

// ============================ Toast 提示 ============================
function toast(msg, kind, ms){
  const box = $('toasts');
  while (box.children.length >= 4) box.removeChild(box.firstChild);
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .2s';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, ms || 2600);
}

// ============================ 状态与图标 ============================
// P2.1：每端口一个视图（数据层多端口化；界面上仍只显示当前活动端口）
const views = new Map();   // port -> PortView
let cur = null;            // 当前活动视图
let pendingRequesterId = null, pendingPort = null, pollTimer = null;

function setDot(id, state, title){
  const d = $(id);
  if (!d) return;
  d.className = 'dot' + (state ? ' ' + state : '');
  if (title) d.title = title;
}
function setBadge(state, text, title){
  $('dot').className = 'dot' + (state ? ' ' + state : '');
  $('badgeText').textContent = text;
  $('badge').title = title || text;
}
/** 私有端口在本机界面上的标记（远程页面根本拿不到私有端口数据） */
function badgeSuffix(){
  return cur.privacyPrivate ? ' · 🔒仅本机' : '';
}

// ============================ 主题与字号 ============================
// 每套主题同时覆盖：界面 CSS 变量(vars) + xterm 调色板(term)
const THEMES = {
  dark: {
    label: '深色',
    vars: {
      '--bg':'#0d1117','--panel':'#161b22','--panel-2':'#1c2128','--panel-3':'#262d36',
      '--border':'#30363d','--border-strong':'#4a5561','--text':'#e6edf3','--muted':'#9aa4b2',
      '--accent':'#2f81f7','--accent-hover':'#4b93f8','--ok':'#3fb950','--warn':'#d29922',
      '--err':'#f85149','--off':'#6e7681','--t-bg':'#0d1117',
      '--danger-bg':'#3d1418','--danger-bg-hover':'#52191f','--danger-border':'#7d2b31','--danger-text':'#ffb4b0',
      '--scroll':'#39414d','--scroll-hover':'#4d5765','--ico':'#6cb6ff',
      '--sheen':'rgba(255,255,255,.045)','--accent-soft':'rgba(47,129,247,.16)','--accent-soft-2':'rgba(47,129,247,.09)',
      '--shadow-sm':'0 1px 2px rgba(0,0,0,.32)','--shadow':'0 2px 6px rgba(0,0,0,.32), 0 14px 32px rgba(0,0,0,.28)',
      '--glow':'0 4px 14px rgba(47,129,247,.32)','--inset':'inset 0 1px 2px rgba(0,0,0,.28)'
    },
    term: { bg:'#0d1117', fg:'#e6edf3', cursor:'#58a6ff', sel:'#264f78', selFg:'#ffffff' }
  },
  light: {
    label: '亮色',
    vars: {
      '--bg':'#f6f8fa','--panel':'#ffffff','--panel-2':'#f6f8fa','--panel-3':'#eaeef2',
      '--border':'#d0d7de','--border-strong':'#afb8c1','--text':'#1f2328','--muted':'#57606a',
      '--accent':'#0969da','--accent-hover':'#0a5fc4','--ok':'#1a7f37','--warn':'#9a6700',
      '--err':'#cf222e','--off':'#8c959f','--t-bg':'#ffffff',
      '--danger-bg':'#ffebe9','--danger-bg-hover':'#ffd8d3','--danger-border':'#ffc1bc','--danger-text':'#cf222e',
      '--scroll':'#c9d1d9','--scroll-hover':'#b1b9c1','--ico':'#0969da',
      '--sheen':'rgba(255,255,255,.65)','--accent-soft':'rgba(9,105,218,.11)','--accent-soft-2':'rgba(9,105,218,.06)',
      '--shadow-sm':'0 1px 2px rgba(31,35,40,.07)','--shadow':'0 2px 6px rgba(31,35,40,.08), 0 14px 30px rgba(31,35,40,.08)',
      '--glow':'0 4px 14px rgba(9,105,218,.22)','--inset':'inset 0 1px 2px rgba(31,35,40,.06)'
    },
    term: { bg:'#ffffff', fg:'#1f2328', cursor:'#0969da', sel:'#b6d7ff', selFg:'#1f2328' }
  },
  sepia: {
    label: '护眼',
    vars: {
      '--bg':'#1f1b16','--panel':'#26211a','--panel-2':'#2e281f','--panel-3':'#3a3226',
      '--border':'#4a4033','--border-strong':'#6b5c47','--text':'#e8dfd0','--muted':'#b3a591',
      '--accent':'#d0a35c','--accent-hover':'#e0b56e','--ok':'#7fb069','--warn':'#d9a441',
      '--err':'#e06c75','--off':'#8a7c68','--t-bg':'#1f1b16',
      '--danger-bg':'#3a241f','--danger-bg-hover':'#4d2f28','--danger-border':'#7a4a3c','--danger-text':'#f0b8ae',
      '--scroll':'#5a4e3d','--scroll-hover':'#6f6049','--ico':'#e0b56e',
      '--sheen':'rgba(255,240,220,.04)','--accent-soft':'rgba(208,163,92,.17)','--accent-soft-2':'rgba(208,163,92,.09)',
      '--shadow-sm':'0 1px 2px rgba(0,0,0,.38)','--shadow':'0 2px 6px rgba(0,0,0,.38), 0 14px 30px rgba(0,0,0,.32)',
      '--glow':'0 4px 14px rgba(208,163,92,.26)','--inset':'inset 0 1px 2px rgba(0,0,0,.3)'
    },
    term: { bg:'#1f1b16', fg:'#d8cfc0', cursor:'#e0a458', sel:'#4a3b28', selFg:'#f0e8dc' }
  },
  contrast: {
    label: '高对比',
    vars: {
      '--bg':'#000000','--panel':'#000000','--panel-2':'#0a0a0a','--panel-3':'#1a1a1a',
      '--border':'#6e6e6e','--border-strong':'#a0a0a0','--text':'#ffffff','--muted':'#dcdcdc',
      '--accent':'#0a5fd0','--accent-hover':'#0f74ff','--ok':'#00e676','--warn':'#ffd400',
      '--err':'#ff5252','--off':'#9e9e9e','--t-bg':'#000000',
      '--danger-bg':'#3a0000','--danger-bg-hover':'#5c0000','--danger-border':'#ff5252','--danger-text':'#ffb3b3',
      '--scroll':'#7a7a7a','--scroll-hover':'#a0a0a0','--ico':'#7cc4ff',
      '--sheen':'rgba(255,255,255,.06)','--accent-soft':'rgba(15,116,255,.28)','--accent-soft-2':'rgba(15,116,255,.16)',
      '--shadow-sm':'0 0 0 1px #000','--shadow':'0 0 0 1px #000','--glow':'0 0 0 1px rgba(15,116,255,.7)',
      '--inset':'inset 0 1px 2px #000'
    },
    term: { bg:'#000000', fg:'#ffffff', cursor:'#00ffff', sel:'#0050a0', selFg:'#ffffff' }
  }
};
let themeKey = localStorage.getItem('termTheme') || 'dark';
if (!THEMES[themeKey]) themeKey = 'dark';
let fontSize = Number(localStorage.getItem('termFontSize')) || 15;
if (!Number.isFinite(fontSize) || fontSize < 8 || fontSize > 32) fontSize = 15;

function applyTheme(){
  const t = THEMES[themeKey];
  for (const [k, v] of Object.entries(t.vars)) document.documentElement.style.setProperty(k, v);
  $('theme').value = themeKey;
  // 主题要作用到【所有端口】的终端，而不只是当前活动的那一个
  for (const v of views.values()){
    v.term.options.theme = { background:t.term.bg, foreground:t.term.fg, cursor:t.term.cursor,
      selectionBackground:t.term.sel, selectionForeground:t.term.selFg };
  }
  fit();
}
function setTheme(k){
  if (!THEMES[k]) return;
  themeKey = k;
  localStorage.setItem('termTheme', k);
  applyTheme();
  toast('配色：' + $('theme').selectedOptions[0].textContent, 'info', 1500);
}
function bumpFont(d){
  const next = Math.min(32, Math.max(8, fontSize + d));
  if (next === fontSize) return;
  fontSize = next;
  localStorage.setItem('termFontSize', String(fontSize));
  for (const v of views.values()) v.term.options.fontSize = fontSize;
  fit();
  toast('字号 ' + fontSize + ' px', 'info', 1300);
}

