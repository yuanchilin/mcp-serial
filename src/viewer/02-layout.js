// ============================ 多端口视图层（P2.1） ============================
// 每个端口一个独立视图：自己的终端实例、自己的 WS/SSE、自己的日志与控制权状态。
// 界面在 P2.1 阶段仍只显示"当前活动端口"（标签栏在 P2.2 加），因此 N=1 时行为与改造前一致。
function makeView(port){
  const el = document.createElement('div');
  el.className = 'term-pane';
  el.dataset.port = port;
  $('term').appendChild(el);
  const term = new Terminal({
    fontSize: fontSize,
    fontFamily: 'Consolas,Monaco,"Cascadia Mono",monospace',
    cursorBlink: true,
    scrollback: 5000,
    theme: (() => { const t = THEMES[themeKey]; return { background:t.term.bg, foreground:t.term.fg,
      cursor:t.term.cursor, selectionBackground:t.term.sel, selectionForeground:t.term.selFg }; })(),
  });
  term.open(el);
  const view = {
    port, el, term,
    ws: null, evtSrc: null, evtSrcPort: null, log: '', wsRetry: null, status: null,
    isController: false, connected: false, lastSendWarn: 0,
    privacyAudience: null, privacyPrivate: false, privacyLoaded: null,
    /** 当前 WS 是为哪个端口建的（端口没变就不必重建，避免多余连接） */
    wsPort: null,
  };
  term.onData(data => sendInput(view, data));
  // 选中内容也能复制 → 选择变化时刷新"复制/保存"的可用性
  if (term.onSelectionChange) term.onSelectionChange(() => { if (view === cur) updateLogUI(view); });
  term.onScroll(() => { if (view === cur) updateBottomBtn(); });
  term.element.addEventListener('wheel', e => {
    if (e.ctrlKey){ e.preventDefault(); bumpFont(e.deltaY > 0 ? -1 : 1); }
  }, { passive: false });
  if (window.ResizeObserver) new ResizeObserver(() => { if (view === cur) scheduleFit(); }).observe(el);
  views.set(port, view);
  return view;
}
/** 取（必要时创建）某端口的视图 */
function viewFor(port){ return views.get(port) || makeView(port); }
/** 切换操作端口：只切换显示，不销毁、不重连（下拉选择 / 点列表都走这里） */
function activate(port){
  if (cur && cur.port === port) return cur;
  const view = viewFor(port);
  for (const other of views.values()) other.el.hidden = (other !== view);
  cur = view;
  pendingRequesterId = null;
  // 只记"真的端口"：占位视图（port 为空）不能把用户上次的选择抹掉，
  // 否则 F5 之后就没有可恢复的目标，只能退化成"接上唯一在跑的那一路"。
  if (port){ try{ localStorage.setItem('activePort', port); }catch(_){} }
  syncSidebarFor(view);
  requestAnimationFrame(() => fit());   // 隐藏容器尺寸为 0，必须先显示再 fit
  setTimeout(fit, 80);
  if (view.connected) view.term.focus();
  return view;
}
/** 用户上次停留的操作端口（刷新后据此恢复，不替用户改选） */
function savedActivePort(){ try{ return localStorage.getItem('activePort') || ''; }catch(_){ return ''; } }
/** 侧栏跟随活动标签：端口/波特率下拉、统计、可见性、控制权都切到这一路 */
function syncSidebarFor(view){
  if (!view) return;
  // 切换端口时进度块不该跟着串台（正在传输时保留）
  if (!sending) $('fileProg').hidden = true;
  const p = view.port || (view.status && view.status.port) || '';
  if (p){
    // 只同步仍在下拉里的端口（或正在跑的）；已拔掉且扫描不到的端口不再重新塞回来
    const has = [...$('ps').options].some(o => o.value === p);
    if (!has && isRunning(p)) ensurePortOption(p);
    if (has || isRunning(p)) $('ps').value = p;
  }
  resetUserPicks();                                   // 换标签 = 换目标端口，旧的手选作废
  if (view.status) renderStatus(view, view.status);    // 用缓存状态立即重画，不等下一次轮询
  else {
    // 这一路从没连上过（或已断开且无状态）：清掉上一路的侧栏内容，
    // 但"可见性"要留着 —— 未连接也能先把"仅本机可见"设好
    $('ctrlSec').hidden = true; $('statsSec').hidden = true;
    setBadge('', '未连接', '串口未打开');
    renderPrivacy(view);
    updateSendUI(view);
    updateLogUI(view);
  }
  updateCtrlUI(view, view.status ? view.status.controllerClientId : null);
  updateConnectButton();
}

// ============================ 自适应尺寸 ============================
const meas = document.createElement('span');
meas.setAttribute('aria-hidden', 'true');
meas.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;top:-9999px';
meas.textContent = 'W';
function fit(){
  if (!cur || !cur.term || cur.el.hidden) return;
  const el = cur.el;
  const w = el.clientWidth, h = el.clientHeight;
  if (w < 20 || h < 20) return;
  if (!meas.isConnected) document.body.appendChild(meas);
  meas.style.font = cur.term.options.fontSize + 'px ' + cur.term.options.fontFamily;
  const cw = meas.getBoundingClientRect().width || 8;
  const ch = cur.term.options.fontSize * 1.35;
  cur.term.resize(Math.max(2, Math.floor(w / cw)), Math.max(2, Math.floor(h / ch)));
}
function scheduleFit(){
  requestAnimationFrame(() => fit());
}
window.addEventListener('resize', scheduleFit);

// ============================ 设置面板开合 ============================
// 窄屏(≤980px)：侧栏是抽屉，用 nav-open 控制；宽屏：整栏收起，用 nav-collapsed 控制（记忆到本地）
const isNarrow = () => window.matchMedia('(max-width:980px)').matches;
function toggleNav(force){
  const btn = $('navToggle');
  if (isNarrow()){
    const open = (force === undefined) ? !document.body.classList.contains('nav-open') : !!force;
    document.body.classList.toggle('nav-open', open);
    if (btn) btn.setAttribute('aria-expanded', String(open));
  }else{
    const collapsed = (force === undefined) ? !document.body.classList.contains('nav-collapsed') : !force;
    document.body.classList.toggle('nav-collapsed', collapsed);
    localStorage.setItem('navCollapsed', collapsed ? '1' : '0');
    if (btn) btn.setAttribute('aria-expanded', String(!collapsed));
    toast(collapsed ? '设置面板已收起（点 ☰ 展开）' : '设置面板已展开', 'info', 1400);
  }
  setTimeout(scheduleFit, 210);
}
// 启动时恢复宽屏收起状态
if (!isNarrow() && localStorage.getItem('navCollapsed') === '1'){
  document.body.classList.add('nav-collapsed');
  const b = $('navToggle'); if (b) b.setAttribute('aria-expanded', 'false');
}

// ============================ 设置面板宽度（拖拽 / 记忆） ============================
// 宽屏改网格列宽 --sbw，窄屏改抽屉宽度 --dwr，两者各自记忆；
// 越界一律夹在 200 ~ min(560px, 50vw)，拖动过程中让终端跟着重算行列数。
const SB_MIN = 200, SB_MAX_PX = 560, SB_MAX_FRAC = 0.5, SB_DEFAULT = 236, DWR_DEFAULT = 286;
const sbNarrow = () => window.matchMedia('(max-width:980px)').matches;
function sbMaxPx(){ return Math.max(SB_MIN, Math.min(SB_MAX_PX, Math.floor(window.innerWidth * SB_MAX_FRAC))); }
function sbCurrent(){
  const v = getComputedStyle(document.documentElement).getPropertyValue(sbNarrow() ? '--dwr' : '--sbw');
  return parseFloat(v) || (sbNarrow() ? DWR_DEFAULT : SB_DEFAULT);
}
function setPanelWidth(px, opts){
  const o = opts || {};
  const narrow = o.narrow === undefined ? sbNarrow() : o.narrow;
  const w = Math.max(SB_MIN, Math.min(sbMaxPx(), Math.round(Number(px) || 0)));
  document.documentElement.style.setProperty(narrow ? '--dwr' : '--sbw', w + 'px');
  if (o.save !== false){
    try{ localStorage.setItem(narrow ? 'drawerWidth' : 'sidebarWidth', String(w)); }catch(_){}
  }
  const el = $('sbResize');
  if (el){
    el.setAttribute('aria-valuenow', String(w));
    el.setAttribute('aria-valuemin', String(SB_MIN));
    el.setAttribute('aria-valuemax', String(sbMaxPx()));
  }
  scheduleFit();
  return w;
}
function restorePanelWidth(){
  try{
    const sw = Number(localStorage.getItem('sidebarWidth'));
    if (Number.isFinite(sw) && sw > 0) setPanelWidth(sw, { narrow: false, save: false });
    const dw = Number(localStorage.getItem('drawerWidth'));
    if (Number.isFinite(dw) && dw > 0) setPanelWidth(dw, { narrow: true, save: false });
  }catch(_){}
}
function initResizer(){
  const el = $('sbResize');
  if (!el) return;
  let dragging = false;
  const stop = () => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    document.body.classList.remove('resizing');
    setTimeout(scheduleFit, 80);
  };
  el.addEventListener('pointerdown', ev => {
    dragging = true;
    el.classList.add('dragging');
    document.body.classList.add('resizing');
    try{ el.setPointerCapture(ev.pointerId); }catch(_){}
    ev.preventDefault();
  });
  el.addEventListener('pointermove', ev => {
    if (!dragging) return;
    // 侧栏与抽屉都贴左边缘 → 宽度就是指针的 x
    setPanelWidth(ev.clientX);
  });
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointercancel', stop);
  el.addEventListener('lostpointercapture', stop);
  el.addEventListener('dblclick', () => setPanelWidth(sbNarrow() ? DWR_DEFAULT : SB_DEFAULT));
  el.addEventListener('keydown', ev => {
    const cur = sbCurrent();
    if (ev.key === 'ArrowLeft'){ setPanelWidth(cur - 16); ev.preventDefault(); }
    else if (ev.key === 'ArrowRight'){ setPanelWidth(cur + 16); ev.preventDefault(); }
    else if (ev.key === 'Home'){ setPanelWidth(sbNarrow() ? DWR_DEFAULT : SB_DEFAULT); ev.preventDefault(); }
  });
  // 窗口变窄/变宽时 50vw 上限会变 → 重新夹一次（不写记忆）
  window.addEventListener('resize', () => setPanelWidth(sbCurrent(), { save: false }));
}
restorePanelWidth();
initResizer();

// ============================ 控制权对话框 ============================
function showCtrlDialog(requesterId, requesterName, port){
  pendingRequesterId = requesterId;
  pendingPort = port || (cur && cur.port) || '';
  $('ctrl-msg').textContent = '客户端 ' + (requesterName || requesterId.slice(0, 8)) + ' 申请' +
    (pendingPort ? ('「' + pendingPort + '」') : '') + '控制权，是否同意？';
  $('ctrlOverlay').classList.add('open');
  $('ctrlDialog').classList.add('open');
}
function hideCtrlDialog(){
  pendingRequesterId = null;
  pendingPort = null;
  $('ctrlDialog').classList.remove('open');
  // 遮罩是"控制权对话框 / 发送确认框"共用的：另一个还开着就不能撤
  if (!$('confirmBox').classList.contains('open')) $('ctrlOverlay').classList.remove('open');
}
async function respondControl(approve){
  const requesterId = pendingRequesterId, port = pendingPort;
  if (!requesterId){ hideCtrlDialog(); return; }
  try{
    // 控制权按端口：应答也要带 port（多路时省略会被服务端拒绝）
    const r = await fetch(tk(B + '/respond-control'), { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ clientId:CID, requesterId, approve, port }) });
    if (!r.ok){
      const d = await r.json().catch(() => ({}));
      toast('响应失败：' + (d.error || ('HTTP ' + r.status)), 'err', 4000);
    }
  }catch(_){ toast('响应失败：网络错误', 'err'); }
  hideCtrlDialog();
}

// ============================ 控制端 UI ============================
function updateCtrlUI(view, controllerId){
  if (!view) return;
  const wasController = view.isController;
  view.isController = (controllerId === CID);
  if (view !== cur) return;          // 只有活动端口驱动侧栏/徽标
  const who = controllerId ? (controllerId === CID ? '本机（你）' : controllerId.slice(0, 8)) : '无';
  $('ctrlWho').textContent = who;
  if (view.connected){
    const label = (view.status && view.status.port) || $('ps').value || '串口';
    const rate = (view.status && view.status.baudRate) || $('bs').value || '';
    setBadge(view.isController ? 'ok' : 'warn',
      label + (rate ? ' · ' + rate : '') + (view.isController ? ' · 控制端' : ' · 监视端') + badgeSuffix(),
      view.isController ? '本机持有控制权，可直接发送数据' : '监视模式：只读，发送前需申请或强制接管控制权');
    $('ctrlSec').hidden = view.isController;
    const cbBtn = $('cb');
    cbBtn.title = view.isController ? '断开串口（会释放端口）' : '监视端：断开需要先申请或强制接管控制权';
    renderPrivacy(view);   // 控制权变化时刷新"可见性"开关的可编辑状态
    if (!wasController && view.isController) toast('已获得控制权', 'ok');
    if (wasController && !view.isController) toast('已失去控制权', 'warn');
  }
  updateSendUI(view);   // 控制权变了 → 发送按钮的可用性跟着变
}

// 关键：状态刷新不得覆盖"用户手选的目标端口/波特率"，
// 否则刚在下拉里选好另一个口，2 秒内就被回滚成当前活动端口 → 永远切不过去。
let psUserPicked = false, bsUserPicked = false;
function resetUserPicks(){ psUserPicked = false; bsUserPicked = false; }

