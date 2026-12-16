// ============================ 发送文件（原始字节 → 串口） ============================
/** 发送按钮与同组参数如实反映"这一路现在能不能发"：未连接 / 监视端一律置灰并说明原因 */
function updateSendUI(view){
  const v = (view && view !== cur) ? null : (view || cur);   // 这些控件只反映当前操作端口
  const btn = $('sendFileBtn');
  if (!btn || !v) return;
  const st = v.status || {};
  // 连接状态看两处：视图标记 + 最近一次状态（SSE 里两者更新的先后顺序不固定）
  const connected = st.connected === true || (v.connected && st.connected !== false);
  const can = connected && !!v.isController;
  const busy = sending;                       // 传输进行中：所有发起/参数控件统一保持置灰，别被状态刷新重新点亮
  const busyWhy = '正在传输中（等待完成或先取消）';
  btn.disabled = !can || busy;
  btn.title = busy ? busyWhy : (!connected
    ? '串口未连接：先「连接」并取得控制权后才能发送文件'
    : (v.isController
        ? '把本地文件的原始字节直接写入串口（二进制安全，不追加行尾、不等待响应）'
        : '监视端只读，不能发送数据；需要先「申请控制」或「强制接管」这一路的控制权'));
  // 同一组的参数必须一起置灰：按钮灰着、参数还能改，就是在骗人
  const why = !connected ? '串口未连接' : '监视端只读（需先取得控制权）';
  for (const [id, label] of [['chunkKB', '每块字节数'], ['chunkDelay', '块间延时']]){
    const inp = $(id);
    if (!inp) continue;
    inp.disabled = !can || busy;
    inp.title = busy ? (label + '不可改：' + busyWhy) : (can ? (label + '：仅本次发送有效') : (label + '不可改：' + why));
  }
  // 「载入历史缓冲」只依赖连接（不看控制权）：断开时也如实置灰
  const hist = $('histBtn');
  if (hist){
    hist.disabled = !connected;
    hist.title = connected
      ? '按需载入服务端环形缓冲区里的历史（附在当前内容之后；新窗口默认是空的）'
      : '串口未连接：先「连接」再载入历史';
  }
  // XMODEM 发送与普通发送同权：非控制端/未连接/传输中一律置灰（模式选择也一起）
  const xdBtn = $('xdBtn'), xdSel = $('xdMode');
  if (xdBtn){
    xdBtn.disabled = !can || busy;
    xdBtn.title = busy ? busyWhy : (can
      ? '用 XMODEM 协议发送（逐块等 ACK、超时自动重传；适合只吃 XMODEM 的 bootloader）'
      : (connected ? '监视端只读，不能发送数据；需要先「申请控制」或「强制接管」' : '串口未连接：先「连接」才能发送'));
  }
  if (xdSel){
    xdSel.disabled = !can || busy;
    xdSel.title = busy ? busyWhy : (can ? 'auto：由对端握手字符决定（\'C\'=CRC16，NAK=8 位校验和）'
      : (connected ? '监视端不可改：需先取得控制权' : '串口未连接'));
  }
  const xdWaitEl = $('xdWait');
  if (xdWaitEl){
    xdWaitEl.disabled = !can || busy;
    if (xdWaitEl.parentElement) xdWaitEl.parentElement.title = busy ? busyWhy : (can
      ? '勾选：不限重试次数、握手也不超时，一直等到对端回应（或你点「取消发送」）；不勾则握手 10s、每块最多重试 10 次'
      : (connected ? '监视端不可改：需先取得控制权' : '串口未连接'));
  }
  // XMODEM 接收：同样只有控制端可发起（接收期间也要占用该端口的传输锁）
  const xdRecvBtn = $('xdRecvBtn'), xdRecvSel = $('xdRecvMode'), xdRecvWaitEl = $('xdRecvWait');
  if (xdRecvBtn){
    xdRecvBtn.disabled = !can || busy;
    xdRecvBtn.title = busy ? busyWhy : (can
      ? '用 XMODEM 协议从设备接收数据并下载到本机（先让设备进入 XMODEM 发送模式）'
      : (connected ? '监视端只读，不能发起传输；需要先「申请控制」或「强制接管」' : '串口未连接：先「连接」才能接收'));
  }
  if (xdRecvSel){
    xdRecvSel.disabled = !can || busy;
    xdRecvSel.title = busy ? busyWhy : (can ? 'CRC16：接收端周期发 \'C\'（常见）；校验和：周期发 NAK（老设备）'
      : (connected ? '监视端不可改：需先取得控制权' : '串口未连接'));
  }
  if (xdRecvWaitEl){
    xdRecvWaitEl.disabled = !can || busy;
    if (xdRecvWaitEl.parentElement) xdRecvWaitEl.parentElement.title = busy ? busyWhy : (can
      ? '勾选：不限重试次数、握手也不超时，一直等到设备开始发送（或你点「取消接收」）；不勾则握手 10s、每块最多重试 10 次'
      : (connected ? '监视端不可改：需先取得控制权' : '串口未连接'));
  }
  // 取消按钮按角色置灰：监视端根本不该能发起传输，也就不该看到能点的取消
  const cancel = $('cancelSendBtn');
  if (cancel){
    cancel.disabled = !can || sendCancelled;
    cancel.title = can
      ? '中断当前传输（XMODEM 会立刻停止协议状态机）'
      : (connected ? '监视端只读：不能发送，也不能取消' : '串口未连接');
  }
  // 不能发送的这一路，进度框一律收起（否则别的客户端传输失败时会在监视端留下"失败"框）
  if (!can) $('fileProg').hidden = true;
}
let sending = false, sendCancelled = false;
let xdPending = false;      // 本次文件选择是否走 XMODEM
let xdActive = false;       // 当前是否有一个 XMODEM 传输在跑（取消时要通知服务端）
let currentSendAbort = null; // 普通发送中"正在飞行的那一块请求"，取消时立刻打断
function xferPort(){ return (cur.status && cur.status.port) || cur.port || $('ps').value || ''; }
function pickFile(){
  if (!cur.connected){ toast('请先连接串口', 'warn'); return; }
  if (!cur.isController){ toast('监视端不能发送数据，请先「申请控制」或「强制接管」', 'warn', 3600); return; }
  if (sending){ toast('正在发送中，请等待或先取消', 'warn'); return; }
  xdPending = false;
  $('filePick').click();
}
function pickXmodemFile(){
  if (!cur.connected){ toast('请先连接串口', 'warn'); return; }
  if (!cur.isController){ toast('监视端不能发送数据，请先「申请控制」或「强制接管」', 'warn', 3600); return; }
  if (sending){ toast('正在传输中，请等待或先取消', 'warn'); return; }
  xdPending = true;
  $('filePick').click();
}
function cancelSend(){
  if (!sending){
    toast('当前没有正在进行的传输', 'info', 1500);
    return;
  }
  if (sendCancelled) return;                 // 防连点
  sendCancelled = true;
  const btn = $('cancelSendBtn');
  if (btn){ btn.disabled = true; btn.textContent = '正在取消…'; }
  // 立刻给反馈（之前只有 XMODEM 分支才提示，普通发送点了像"没反应"）
  toast(xdActive ? '正在中断 XMODEM 传输…' : '正在停止发送…', 'warn', 2500);
  // 普通发送：立刻打断正在飞行的那一块；XMODEM：服务端在跑协议，必须显式通知它中断
  if (xdActive){
    fetch(tk(B + '/xmodem-cancel'), { method:'POST', headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ port: xferPort(), clientId: CID }) }).catch(() => {});
  } else if (currentSendAbort){
    try{ currentSendAbort.abort(); }catch(_){}
  }
}
/** 发送结束后恢复取消按钮（每路发送的 finally 里都会调） */
function resetCancelBtn(){
  const btn = $('cancelSendBtn');
  if (btn){ btn.disabled = false; btn.textContent = '取消传输'; }
}
/** XMODEM 进度（由该端口的 SSE xfer 事件驱动） */
function renderXferProgress(d){
  const recv = d.direction === 'recv';
  const bar = $('bar-file');
  // 接收方向不知道总大小：用不确定进度条（滑动动画），不要假装 100%
  if (bar) bar.classList.toggle('indeterminate', recv && (d.state === 'start' || d.state === 'progress'));
  if (d.state === 'start'){
    $('fileProg').hidden = false;
    $('fileProgName').textContent = (d.label || (recv ? '接收' : '文件')) + '（XMODEM ' + (d.mode || 'crc') + (recv ? ' 接收' : '') + '）';
    $('fileProgPct').textContent = '0%';
    $('fileFill').style.width = '0%';
    $('fileProgText').textContent = recv ? '0 B' : ('0 B / ' + fmtBytes(d.totalBytes || 0));
    $('fileRate').textContent = recv ? '等待设备开始发送…' : '等待对端握手…';
    return;
  }
  if (d.state === 'progress'){
    if (recv){
      $('fileProgPct').textContent = '接收中';
      $('fileProgText').textContent = fmtBytes(d.receivedBytes || 0)
        + ' · 块 ' + (d.blocks || 0) + (d.retries ? (' · 重传 ' + d.retries) : '');
      $('fileRate').textContent = Math.round(d.rateBps || 0) + ' B/s' + (d.message ? (' · ' + d.message) : '');
      return;
    }
    const pct = d.totalBytes ? (d.sentBytes / d.totalBytes * 100) : 0;
    $('fileProgPct').textContent = pct.toFixed(pct >= 99.95 ? 0 : 1) + '%';
    $('fileFill').style.width = Math.min(100, pct).toFixed(1) + '%';
    $('fileProgText').textContent = fmtBytes(d.sentBytes) + ' / ' + fmtBytes(d.totalBytes)
      + ' · 块 ' + d.block + '/' + d.totalBlocks + (d.retries ? (' · 重传 ' + d.retries) : '');
    $('fileRate').textContent = Math.round(d.rateBps || 0) + ' B/s' + (d.message ? (' · ' + d.message) : '');
    return;
  }
  if (d.state === 'done'){
    $('fileProgPct').textContent = '100%';
    $('fileFill').style.width = '100%';
    $('fileRate').textContent = recv
      ? ('完成（' + fmtBytes(d.receivedBytes || 0) + ' · 重传 ' + (d.retries || 0) + ' 次）')
      : ('完成（重传 ' + (d.retries || 0) + ' 次）');
    hideProgLater();
    return;
  }
  if (d.state === 'error'){
    $('fileProgPct').textContent = '失败';
    $('fileRate').textContent = '失败：' + (d.error || '未知原因');
    hideProgLater();   // 失败也要自动收起，不能一直挂在界面上
  }
}
/** 传输结束后收起进度块（5 秒；发起页的 finally 通常已收过一次，这里是兜底） */
function hideProgLater(){
  setTimeout(() => { if (!sending) $('fileProg').hidden = true; }, 5000);
}
/** 用 XMODEM 从设备接收：POST /xmodem-receive 等待设备发送；成功拿到二进制并触发下载 */
async function startXmodemReceive(){
  if (!cur.connected){ toast('请先连接串口', 'warn'); return; }
  if (!cur.isController){ toast('监视端不能发起传输，请先「申请控制」或「强制接管」', 'warn', 3600); return; }
  if (sending){ toast('正在传输中，请等待或先取消', 'warn'); return; }
  const mode = ($('xdRecvMode') && $('xdRecvMode').value) || 'crc';
  const waitForever = !$('xdRecvWait') || $('xdRecvWait').checked;
  const port = xferPort();
  sending = true; sendCancelled = false; xdActive = true;
  if ($('cancelSendBtn')) $('cancelSendBtn').textContent = '取消接收';
  updateSendUI();                       // 传输期间统一置灰所有发起/参数控件
  $('fileProg').hidden = false;
  renderXferProgress({ state: 'start', direction: 'recv', label: '等待设备发送', mode, totalBytes: 0 });
  try{
    const r = await fetch(tk(B + '/xmodem-receive?clientId=' + encodeURIComponent(CID)
      + '&port=' + encodeURIComponent(port)
      + '&mode=' + encodeURIComponent(mode)
      + (waitForever ? '&retries=0&handshakeMs=0' : '')
      + '&label=' + encodeURIComponent('xmodem-rx.bin')),
      { method:'POST' });
    if (sendCancelled){
      toast('已取消 XMODEM 接收', 'warn', 3000);
      return;
    }
    if (!r.ok){
      const d = await r.json().catch(() => ({}));
      toast('XMODEM 接收失败：' + (d.error || ('HTTP ' + r.status)), 'err', 7000);
      return;
    }
    const blob = await r.blob();
    const bytes = Number(r.headers.get('x-xmodem-bytes') || blob.size || 0);
    const blocks = r.headers.get('x-xmodem-blocks') || '?';
    const retries = r.headers.get('x-xmodem-retries') || '0';
    const crc = r.headers.get('x-xmodem-crc') === '1';
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const safePort = String(port || 'serial').replace(/[^\w.-]+/g, '_');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'xmodem-' + safePort + '-' + stamp + '.bin';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast('XMODEM 接收完成：' + bytes + ' 字节 · ' + blocks + ' 块 · 重传 ' + retries + ' 次 · ' + (crc ? 'CRC16' : '8 位校验和'), 'ok', 7000);
  }catch(e){
    if (!sendCancelled) toast('XMODEM 接收失败：' + (e && e.message ? e.message : e), 'err', 7000);
  }finally{
    sending = false; xdActive = false;
    resetCancelBtn();
    updateSendUI();
    if (sendCancelled) $('fileProg').hidden = true;
    else setTimeout(() => { if (!sending) $('fileProg').hidden = true; }, 5000);
  }
}

/** 用 XMODEM 发送：整份文件一次 POST 给服务端，进度走 SSE，取消走 /xmodem-cancel */
async function doXmodemSend(file){
  const mode = ($('xdMode') && $('xdMode').value) || 'auto';
  const waitForever = !$('xdWait') || $('xdWait').checked;   // 默认一直等（直到对端回应或用户取消）
  sending = true; sendCancelled = false; xdActive = true;
  if ($('cancelSendBtn')) $('cancelSendBtn').textContent = '取消发送';
  updateSendUI();                       // 传输期间统一置灰所有发起/参数控件
  $('fileProg').hidden = false;
  renderXferProgress({ state: 'start', label: file.name, mode, totalBytes: file.size });
  if (waitForever) $('fileRate').textContent = '等待对端握手…（一直等，点「取消发送」可停止）';
  try{
    const r = await fetch(tk(B + '/xmodem-send?clientId=' + encodeURIComponent(CID)
      + '&port=' + encodeURIComponent(xferPort())
      + '&mode=' + encodeURIComponent(mode)
      + (waitForever ? '&retries=0&handshakeMs=0' : '')
      + '&label=' + encodeURIComponent(file.name)),
      { method:'POST', headers:{ 'Content-Type':'application/octet-stream' }, body: file });
    const d = await r.json().catch(() => ({}));
    if (sendCancelled){
      toast('已取消传输：' + file.name, 'warn', 3000);
      return;
    }
    if (!r.ok || !d.ok){
      toast('XMODEM 传输失败：' + (d.error || ('HTTP ' + r.status)), 'err', 7000);
      return;
    }
    toast('XMODEM 传输完成：' + d.sentBytes + ' 字节 · ' + (d.crc ? 'CRC16' : '8 位校验和')
      + ' · ' + d.blockSize + 'B 块 · 重传 ' + d.retries + ' 次', 'ok', 7000);
  }catch(e){
    if (sendCancelled) toast('已取消传输：' + file.name, 'warn', 3000);
    else toast('XMODEM 传输失败：' + (e && e.message ? e.message : e), 'err', 7000);
  }finally{
    sending = false; xdActive = false;
    resetCancelBtn();
    updateSendUI();
    // 取消要"立即停"：不再等 5 秒
    if (sendCancelled) $('fileProg').hidden = true;
    else setTimeout(() => { if (!sending) $('fileProg').hidden = true; }, 5000);
  }
}
function renderFileProgress(file, sent, t0){
  const pct = file.size ? (sent / file.size * 100) : 100;
  const dt = Math.max((Date.now() - t0) / 1000, 1e-3);
  $('fileProgName').textContent = file.name;
  $('fileProgPct').textContent = pct.toFixed(pct >= 99.95 ? 0 : 1) + '%';
  $('fileFill').style.width = Math.min(100, pct).toFixed(1) + '%';
  $('fileProgText').textContent = fmtBytes(sent) + ' / ' + fmtBytes(file.size);
  $('fileRate').textContent = Math.round(sent / dt) + ' B/s';
}
async function doSendFile(file){
  const chunkKB = Math.max(1, Math.min(1024, Number($('chunkKB').value) || 16));
  const chunkSize = chunkKB * 1024;
  const chunkDelayMs = Math.max(0, Math.min(5000, Number($('chunkDelay').value) || 0));
  sending = true; sendCancelled = false;
  if ($('cancelSendBtn')) $('cancelSendBtn').textContent = '取消发送';
  updateSendUI();                       // 传输期间统一置灰所有发起/参数控件
  $('fileProg').hidden = false;
  const t0 = Date.now();
  let sent = 0;
  let abortNow = null;                 // 正在飞行中的那一块请求：取消要立刻打断它
  try{
    while (sent < file.size){
      if (sendCancelled){
        toast('已取消：' + file.name + ' 已发送 ' + fmtBytes(sent), 'warn', 4000);
        return;
      }
      const slice = file.slice(sent, Math.min(sent + chunkSize, file.size));
      const buf = await slice.arrayBuffer();
      const portParam = (cur.status && cur.status.port) || $('ps').value || '';
      const ac = new AbortController();
      abortNow = ac;
      currentSendAbort = ac;
      const r = await fetch(tk(B + '/send-file?clientId=' + encodeURIComponent(CID)
        + '&port=' + encodeURIComponent(portParam)),
        { method:'POST', headers:{ 'Content-Type':'application/octet-stream' }, body: buf, signal: ac.signal });
      abortNow = null; currentSendAbort = null;
      if (!r.ok){
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || ('HTTP ' + r.status));
      }
      sent += buf.byteLength;
      renderFileProgress(file, sent, t0);
      // 块间延时也要可被打断（50ms 一片地睡，取消立即生效）
      if (chunkDelayMs > 0 && sent < file.size){
        for (let waited = 0; waited < chunkDelayMs && !sendCancelled; waited += 50){
          await new Promise(res => setTimeout(res, Math.min(50, chunkDelayMs - waited)));
        }
      }
    }
    const dt = (Date.now() - t0) / 1000;
    const rate = Math.round(sent / Math.max(dt, 1e-3));
    toast('已发送 ' + file.name + '：' + sent + ' 字节，用时 ' + dt.toFixed(2) + ' s（' + rate + ' B/s）', 'ok', 5000);
  }catch(e){
    if (sendCancelled) toast('已取消：' + file.name + ' 已发送 ' + fmtBytes(sent), 'warn', 4000);
    else toast('发送失败（已发 ' + fmtBytes(sent) + '）：' + (e && e.message ? e.message : e), 'err', 6000);
  }finally{
    abortNow = null; currentSendAbort = null;
    sending = false;
    resetCancelBtn();
    updateSendUI();   // 不能无条件 enable：发送途中若丢了控制权/断开了，按钮必须保持灰着
    if (sendCancelled) $('fileProg').hidden = true;   // 取消立即收起
    else setTimeout(() => { if (!sending) $('fileProg').hidden = true; }, 4000);
  }
}
$('filePick').addEventListener('change', async () => {
  const f = $('filePick').files && $('filePick').files[0];
  const viaXmodem = xdPending;
  xdPending = false;
  $('filePick').value = '';
  if (!f) return;
  // 先体检再发：格式/地址范围/校验一目了然，严重错误必须点一次确认才发
  const rep = await inspectFile(f);
  renderFirmwareInfo(rep);
  if (rep.errors && rep.errors.length){
    const go = await askConfirm('文件有 ' + rep.errors.length + ' 处校验/格式错误', '仍然发送', '取消发送',
      f.name + '：' + rep.errors.slice(0, 3).join('；') +
      (rep.errors.length > 3 ? '（还有 ' + (rep.errors.length - 3) + ' 处）' : '') +
      '\n\n按原样发送可能被对端 bootloader 拒收，或烧进错误数据。');
    if (!go){ toast('已取消发送：' + f.name, 'warn', 3000); return; }
  }
  if (viaXmodem) await doXmodemSend(f);
  else await doSendFile(f);
});

