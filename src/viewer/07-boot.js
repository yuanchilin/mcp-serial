// ============================ 滚动到底部 ============================
function updateBottomBtn(){
  if (!cur.term) return;
  const b = cur.term.buffer.active;
  $('tobottom').style.display = (b.viewportY < b.baseY - 1) ? 'inline-block' : 'none';
}
function scrollBottom(){
  if (!cur.term) return;
  cur.term.scrollToBottom();
  updateBottomBtn();
}

// ============================ 波特率自定义 ============================
// 端口下拉变化 → 主按钮在「连接 / 断开 / 切换到 X」之间切换语义（并记住是用户手选的）
$('ps').addEventListener('change', () => { psUserPicked = true; updateConnectButton(); });

$('bs').addEventListener('change', () => {
  bsUserPicked = true;
  if ($('bs').value !== 'custom') return;
  // 注意：变量名不能叫 cur —— 会遮蔽全局的活动视图（曾因机械替换引入该错误）
  const fallbackBaud = (cur && cur.status && cur.status.baudRate) || 115200;
  const v = prompt('自定义波特率（数字）', String(fallbackBaud));
  const n = Number(v);
  if (Number.isFinite(n) && n > 0){
    const s = String(Math.floor(n));
    if (![...$('bs').options].some(o => o.value === s)){
      const o = document.createElement('option'); o.value = s; o.textContent = s;
      $('bs').insertBefore(o, $('bs').querySelector('[value="custom"]'));
    }
    $('bs').value = s;
  }else{
    $('bs').value = String(fallbackBaud);
  }
});

// ============================ 启动 ============================
function loadScript(src){
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('load failed: ' + src));
    document.head.appendChild(s);
  });
}
async function ensureXterm(){
  if (window.Terminal) return;
  try{
    await loadScript('/vendor/xterm.js');
  }catch(_){
    await loadScript('https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/lib/xterm.min.js');
  }
}
// ============================ 终端输入 ============================
/** 把键盘输入送到该端口自己的 WS（P2.1：按视图，天然不会串到别的端口） */
function sendInput(view, data){
  if (!view) return;
  if (view.ws && view.ws.readyState === WebSocket.OPEN){
    view.ws.send(data);
    if (view === cur){
      const d = $('dotWs');
      d.classList.add('flash');
      setTimeout(() => d.classList.remove('flash'), 180);
    }
  }else if (!view.isController && view.connected){
    const now = Date.now();
    if (now - view.lastSendWarn > 4000){
      view.lastSendWarn = now;
      toast('监视端不能发送数据，请先申请或强制接管控制权', 'warn', 2600);
    }
  }
}

/** 把占位视图（未连接时用）改挂到真实端口名下：SSE/WS 无需重建，终端历史保留 */
function adoptPort(view, port){
  if (!view || view.port === port) return view;
  views.delete(view.port);
  view.port = port;
  view.el.dataset.port = port;
  views.set(port, view);
  return view;
}

async function boot(){
  await ensureXterm();
  // 先建"未连接"占位视图（与改造前一致：无端口时也有一块终端显示等待提示）
  const view = activate('');
  applyTheme();
  fit();
  setTimeout(fit, 80);
  setTimeout(fit, 400);
  view.term.focus();

  try{ await refreshPortOptions({ silent: true }); }catch(_){}
  // 先问清状态再建通道：否则会"占位视图先连一条不带 port 的 WS，认领端口后又重建一条"（白建一条）
  let status = null;
  try{
    const r = await fetch(tk(B + '/status'));
    status = await r.json();
  }catch(_){}
  if (status){
    renderStatus(view, status);
    if (status.connected) adoptPort(view, status.port || '');
  }
  connectSSE(view);            // 此时端口已知 → SSE/WS 都带 port，一次到位
  lastAudience = (status && status.audience) || lastAudience;

  if (status && status.connected){
    view.connected = true;
    updateConnectButton();
    $('ctrlSec').hidden = false; $('statsSec').hidden = false;
    updateCtrlUI(view, status.controllerClientId);
    connectWS(view);
  }else{
    setBadge('', '未连接', '串口未打开');
    view.term.write('等待连接…\r\n');
  }
  updateSendUI(view);                    // 启动时就如实反映：未连接 → 发送按钮置灰
  updateLogUI(view);                     // 还没有任何输出 → 复制/保存日志置灰
  // 先读"上次停留的操作端口"，再决定要不要兜底 —— 读晚了会被兜底自动接上的那一路盖掉
  const saved = savedActivePort();
  startPolling();                        // 常驻心跳：统计 + 发现别处打开的端口（下拉里打 ● 标记）
  startPortEvents();                     // 端口列表 SSE：服务端统一监听热插拔，变化时自动推送
  if (status) reconcilePorts(status, saved);
  if (saved && saved !== (view.port || '')){
    if (views.has(saved) && views.get(saved).connected) activate(saved);
    else if (isRunning(saved)) attachExistingPort(saved);
    else {
      // 上次停留的端口现在没在跑：照样停在它上面（显示未连接），开不开由用户点「连接」
      const v = activate(saved);
      if (v && !v.status && !v.log) v.term.write('未连接：点「连接」打开 ' + saved + '\r\n');
    }
  }
  setDot('dotWs', view.ws ? 'warn' : '', '终端通道（WebSocket）未连接');
}
boot().catch(e => {
  document.body.insertAdjacentHTML('afterbegin',
    '<div style="padding:12px;color:#f85149;font:13px monospace">界面初始化失败：' + (e && e.message ? e.message : e) + '</div>');
});
