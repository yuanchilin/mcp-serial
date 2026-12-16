// ============================ SSE 事件通道（每端口一条） ============================
function connectSSE(view){
  if (!view) return;
  view.__closed = false;                 // 重新启用（关视图时会被置位，避免关掉后又自我重连）
  if (view.evtSrc){ view.evtSrc.close(); view.evtSrc = null; }
  if (view === cur) setDot('dotSse', 'warn', '事件通道（SSE）连接中…');
  const name = navigator.userAgent.slice(0, 30).replace(/\s+/g, ' ');
  const portQ = view.port ? ('&port=' + encodeURIComponent(view.port)) : '';
  view.evtSrc = new EventSource(tk(B + '/events?clientId=' + encodeURIComponent(CID) + '&name=' + encodeURIComponent(name) + portQ));
  view.evtSrc.onopen = () => { if (view === cur) setDot('dotSse', 'ok', '事件通道（SSE）已连接'); };
  view.evtSrc.addEventListener('status', e => {
    try{
      const s = JSON.parse(e.data);
      renderStatus(view, s);
      if (s.connected){
        if (!view.connected){
          view.connected = true;
          if (view === cur){
            updateConnectButton();
            $('ctrlSec').hidden = false; $('statsSec').hidden = false;
          }
          connectWS(view);
          startPolling();
        }
        updateCtrlUI(view, s.controllerClientId);
      }else{
        view.connected = false;
        if (view === cur){
          updateConnectButton();
          setBadge('', '未连接', '串口未打开');
          $('ctrlSec').hidden = true; $('statsSec').hidden = true;
        }
        closeWS(view);
        stopPolling();
      }
    }catch(_){}
  });
  view.evtSrc.addEventListener('control-request', e => {
    try{
      const d = JSON.parse(e.data);
      if (view.isController) showCtrlDialog(d.requesterId, '', d.port || view.port);
    }catch(_){}
  });
  view.evtSrc.addEventListener('control-response', e => {
    try{
      const d = JSON.parse(e.data);
      if (d.approved) toast(d.autoApproved ? '控制权已自动获得（原控制端超时）' : '控制权申请已通过', 'ok');
      else toast('控制权申请被拒绝', 'err');
    }catch(_){}
  });
  view.evtSrc.addEventListener('control-taken', e => {
    try{
      const d = JSON.parse(e.data);
      updateCtrlUI(view, d.newController);
    }catch(_){}
  });
  // XMODEM 传输进度（服务端推给该端口所有客户端；只由"能发送的那一路"显示）
  view.evtSrc.addEventListener('xfer', e => {
    try{
      const d = JSON.parse(e.data);
      if (view !== cur) return;
      // 监视端 / 未连接：不显示发送进度框 —— 它们不能发送，否则别的客户端传输失败/取消后
      // 这个"失败：…"框会一直留在屏幕上，看着像卡住了
      if (!(view.connected && view.isController)){ $('fileProg').hidden = true; return; }
      renderXferProgress(d);
    }catch(_){}
  });
  view.evtSrc.onerror = () => {
    if (view.__closed) return;           // 视图已关闭：不再重连
    if (view === cur) setDot('dotSse', 'err', '事件通道（SSE）断开，2 秒后重连…');
    setTimeout(() => connectSSE(view), 2000);
  };
}

// ============================ WebSocket 终端通道（每端口一条） ============================
/** 主动关闭某端口的终端通道（标记为"有意关闭"，避免触发自动重连） */
function closeWS(view){
  const v = view || cur;
  if (!v || !v.ws) return;
  v.ws.__intentionalClose = true;
  try{ v.ws.close(); }catch(_){}
  v.ws = null;
}

// 必须区分"我们主动关闭"与"连接掉线"：否则 connectWS() 关掉旧连接时，
// 旧连接的 onclose 又排一次重连 → 自激重连风暴（每 1.5s 新建一条 WS，
// 每条都让服务端回放一次缓冲，终端就会把同一段内容反复重画）。
function connectWS(view, force, opts){
  const v = view || cur;
  if (!v) return;
  // 幂等：已有连接且（未要求强制 / 端口没变）就不重建 —— 避免白建一条再关掉
  if (v.ws && (v.ws.readyState === WebSocket.OPEN || v.ws.readyState === WebSocket.CONNECTING)){
    if (!force || v.wsPort === v.port) return;
  }

  if (v.ws) closeWS(v);
  const scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const portQ = v.port ? ('&port=' + encodeURIComponent(v.port)) : '';
  // 默认不带 replay：服务端不补发历史，新窗口/刷新后从空开始（清屏才真正"只是这个窗口的事"）。
  // 只有「载入历史缓冲」会显式要一次历史。
  const replayQ = (opts && opts.replay) ? '&replay=1' : '';
  const next = new WebSocket(tk(scheme + location.host + '/?clientId=' + encodeURIComponent(CID) + portQ + replayQ));
  v.ws = next;
  v.wsPort = v.port;
  next.binaryType = 'arraybuffer';
  next.onopen = () => {
    if (v.wsRetry){ clearTimeout(v.wsRetry); v.wsRetry = null; }
    if (v === cur) setDot('dotWs', 'ok', '终端通道（WebSocket）已连接');
  };
  next.onmessage = e => {
    if (e.data instanceof ArrayBuffer){
      const b = new Uint8Array(e.data);
      v.term.write(b);
      const wasEmpty = !v.log;
      v.log += new TextDecoder().decode(b);
      if (v.log.length > 1 << 20) v.log = v.log.slice(-(1 << 19));
      // 有内容了 → 让"复制/保存"从灰变亮（只在空→非空时动一次 DOM）
      if (wasEmpty && v.log && v === cur && $('copyBtn') && $('copyBtn').disabled) updateLogUI(v);
    }
  };
  next.onclose = () => {
    if (v.ws === next) v.ws = null;
    if (v === cur) setDot('dotWs', 'err', '终端通道已断开');
    if (next.__intentionalClose) return;   // 主动关闭：不重连
    if (v.connected && !v.wsRetry){
      v.wsRetry = setTimeout(() => { v.wsRetry = null; if (v.connected) connectWS(v, true); }, 1500);
    }
  };
  next.onerror = () => { if (v === cur) setDot('dotWs', 'err', '终端通道错误'); };
}

// ============================ 状态轮询（统计 + 发现别处打开的端口） ============================
function startPolling(){
  if (pollTimer) return;          // 常驻心跳：只建一次（断开某一路也不停，否则发现不了新端口）
  pollTimer = setInterval(pollTick, 2000);
}
function stopPolling(){
  if (pollTimer){ clearInterval(pollTimer); pollTimer = null; }
}
async function pollTick(){
  if (document.hidden) return;
  const s = await fetch(tk(B + '/status'))
    .then(r => (r.ok ? r.json() : null))
    .catch(() => null);
  if (!s) return;
  lastAudience = s.audience || lastAudience;
  reconcilePorts(s);
  if (!cur || !cur.connected) return;
  // 一次请求拿到全部端口；活动端口的统计从 ports[] 里挑自己那一路
  const mine = (Array.isArray(s.ports) && s.ports.find(p => p.port === cur.port)) ||
               (s.port === cur.port ? s : null);
  if (mine) renderStatus(cur, mine);
}

// ============================ 连接 / 断开 ============================
/** 主按钮只有两种语义：当前操作端口在跑 → 断开；没跑 → 打开（换端口用上面的下拉框） */
function updateConnectButton(){
  const btn = $('cb');
  if (!btn || !cur) return;
  const selected = $('ps').value;
  if (cur.connected){
    btn.textContent = '断开';
    btn.className = 'danger';
    btn.title = cur.isController
      ? '断开这一路（其他端口不受影响）'
      : '监视端：断开需要先申请或强制接管控制权';
  }else{
    btn.textContent = '连接';
    btn.className = 'primary';
    btn.title = selected ? ('打开 ' + selected) : '请先选择串口';
  }
}

/** 打开端口并切过去（不动其他已在运行的端口）；打开失败则退回原端口 */
async function openPort(port, baud){
  // 复用"等待连接"的占位视图（端口为空且没连上），避免多养一个空终端
  const ph = views.get('');
  const created = !views.has(port) && !(ph && !ph.connected);
  const v = views.get(port) || (ph && !ph.connected ? ph : viewFor(port));
  const fallback = (cur && cur.port) || '';
  $('cb').disabled = true;
  try{
    const r = await fetch(tk(B + '/connect'), { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ port, baudRate: baud, clientId: CID }) });
    if (!r.ok){
      const d = await r.json().catch(() => ({}));
      if (d.error && d.error.includes('没有控制权限')) toast('没有控制权限，请先「申请控制」或「强制接管」', 'warn', 4000);
      else toast('打开 ' + port + ' 失败：' + (d.error || ('HTTP ' + r.status)), 'err', 4000);
      if (created){                              // 新建的空视图：没打开就收拾掉，别留个空视图
        views.delete(v.port);
        try{ v.term.dispose(); }catch(_){}
        try{ v.el.remove(); }catch(_){}
      }
      if (fallback) $('ps').value = fallback;    // 下拉退回原来的操作端口
      updateConnectButton();
      return;
    }
    adoptPort(v, port);
    v.connected = true;
    v.privacyPrivate = false;
    openSetCache.add(port);
    syncPortOptions([...openSetCache]);
    activate(port);                              // 切到刚打开的这一路
    resetUserPicks();
    setBadge('warn', port + ' · ' + baud);
    connectSSE(v);
    connectWS(v, true);
    startPolling();
    await refreshStatus();
    toast('已打开 ' + port + ' @ ' + baud +
      (openPortCount() > 1 ? ('（当前共 ' + openPortCount() + ' 路在运行）') : ''), 'ok');
  }catch(e){
    toast('打开 ' + port + ' 失败：' + (e && e.message ? e.message : e), 'err', 4000);
    if (fallback) $('ps').value = fallback;
  }finally{
    $('cb').disabled = false;
    updateConnectButton();
  }
}

/** 主按钮：当前操作端口在跑 → 断开；没跑 → 打开（下拉已能切换端口，这里只做这个） */
async function tc(){
  if (cur && cur.connected){ await dc(); return; }
  const selected = $('ps').value;
  if (!selected){ toast('请先选择串口', 'warn'); return; }
  await openPort(selected, parseInt($('bs').value, 10) || 115200);
}

/** 兼容旧入口（书签/外部脚本里可能还调 switchTo）：等价于在下拉里选中它 */
async function switchTo(port){
  if (!port) return;
  ensurePortOption(port);
  $('ps').value = port;
  await psChanged();
}
async function dc(){
  // 监视端没有断开权限：服务端会 403。此时【必须什么都不改】，
  // 否则本地状态会假变成"未连接"，随后被 SSE/轮询翻回来 —— 一次假动作 + 闪一下。
  if (!cur) return;
  if (!cur.isController){
    toast('监视端不能断开串口，请先「申请控制」或「强制接管」', 'warn', 3600);
    return;
  }
  // 必须带 port：P1 起 /disconnect 要求显式指定端口（全关需 all:true）
  const targetPort = (cur.status && cur.status.port) || $('ps').value || '';
  $('cb').disabled = true;
  try{
    const r = await fetch(tk(B + '/disconnect'), { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ clientId:CID, port: targetPort }) });
    if (!r.ok){
      const d = await r.json().catch(() => ({}));
      toast('断开失败：' + (d.error || ('HTTP ' + r.status)), 'err', 4000);
      return; // 失败 → 保持原状态不动
    }
  }catch(e){
    toast('断开失败：' + (e && e.message ? e.message : '网络错误'), 'err', 4000);
    return; // 失败 → 保持原状态不动
  }finally{
    $('cb').disabled = false;
  }
  closeWS();
  cur.connected = false;
  // 同步缓存的状态：否则 isRunning() 会拿"断开前"的旧状态当"还在跑"，
  // 再从下拉里选这个端口时会走"接上已开端口"分支（那个端口其实已经关了）
  cur.status = Object.assign({}, cur.status, { connected: false });
  openSetCache.delete(targetPort);          // 下拉里的"运行中"标记立刻跟着撤掉
  syncPortOptions([...openSetCache]);
  resetUserPicks();
  updateConnectButton();
  setBadge('', '未连接', '串口未打开');
  $('ctrlSec').hidden = true; $('statsSec').hidden = true;
  updateSendUI();
  toast('已断开这一路（其他端口不受影响）', 'info', 1800);
}
async function rp(){
  try{
    const r = await fetch(tk(B + '/ports'));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const a = await r.json();
    const keep = $('ps').value;
    $('ps').innerHTML = '<option value="">-- 端口 --</option>';
    a.forEach(p => {
      const o = document.createElement('option');
      o.value = p.path;
      o.dataset.base = p.path + (p.manufacturer ? ' - ' + p.manufacturer : '');
      o.textContent = o.dataset.base;
      $('ps').appendChild(o);
    });
    // 已在跑的端口可能不在这份扫描列表里（例如测试用的假串口）→ 补进来，别让切换器漏项
    for (const p of openSetCache) ensurePortOption(p);
    // 当前选中的 / 正在操作的端口也必须还在：否则一次「刷新」就把下拉和实际操作端口搞脱钩
    if (keep) ensurePortOption(keep);
    if (cur && cur.port) ensurePortOption(cur.port);
    syncPortOptions([...openSetCache]);
    $('ps').value = keep || (cur && cur.port) || '';
    toast('串口列表已刷新（' + a.length + ' 个）', 'info', 1600);
  }catch(e){
    $('ps').innerHTML = '<option value="">获取失败</option>';
    toast('获取串口列表失败：' + (e && e.message ? e.message : e), 'err', 4000);
  }
}

// ============================ 控制权申请 / 接管 ============================
/** 控制权是【按端口】的：这些请求都必须带上当前操作端口，否则多路时服务端会拒绝（400） */
function controlPortOrWarn(action){
  const port = (cur && (cur.port || (cur.status && cur.status.port))) || '';
  if (!port){
    toast('请先在「端口」里选定一路，再' + action, 'warn', 3000);
    return '';
  }
  return port;
}
async function requestControl(){
  const port = controlPortOrWarn('申请控制权');
  if (!port) return;
  try{
    const r = await fetch(tk(B + '/request-control'), { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ clientId: CID, port }) });
    const d = await r.json().catch(() => ({}));
    toast(d.message || (r.ok ? '已发送申请' : ('申请失败：' + (d.error || r.status))), r.ok ? 'info' : 'err');
  }catch(_){ toast('申请失败：网络错误', 'err'); }
}
async function forceControl(){
  const port = controlPortOrWarn('强制接管');
  if (!port) return;
  try{
    const r = await fetch(tk(B + '/force-control'), { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ clientId: CID, port }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.ok) toast(d.message || ('已强制接管 ' + port + ' 的控制权'), 'ok');
    else toast(d.error || ('强制接管失败：HTTP ' + r.status), 'err', 4000);
  }catch(e){ toast('强制接管失败：' + (e && e.message ? e.message : '网络错误'), 'err'); }
}

