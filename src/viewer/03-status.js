// ============================ 状态渲染 ============================
function renderStatus(view, s){
  if (!view) return;
  view.status = s;
  if (s.audience) view.privacyAudience = s.audience;
  if (typeof s.private === 'boolean') view.privacyPrivate = s.private;
  // 端口标签/侧栏/统计只反映【当前活动端口】；非活动视图仅保存状态（P2.2 的标签栏要用）
  if (view !== cur) return;
  if (s.connected && s.port){
    // 端口下拉里没有该端口时补一项（例如启动时自动连接的端口不在当前列表）；
    // 断开态不补：已拔掉的端口不应因为一条状态推送又被塞回下拉
    if (![...$('ps').options].some(o => o.value === s.port)){
      const o = document.createElement('option'); o.value = s.port; o.textContent = s.port;
      $('ps').appendChild(o);
    }
    if (!psUserPicked) $('ps').value = s.port;   // 用户手选过就尊重他的选择
  }
  if (s.baudRate){
    const v = String(s.baudRate);
    if (![...$('bs').options].some(o => o.value === v)){
      const o = document.createElement('option'); o.value = v; o.textContent = v;
      $('bs').appendChild(o);
    }
    if (!bsUserPicked) $('bs').value = v;
  }
  const stats = s.stats || {};
  const total = stats.totalBytes || 0, max = stats.bufferMaxSize || 1;
  // 徽标也在这里画：否则切到"已断开"的那一路时，徽标会留着上一路的端口名（张冠李戴）
  if (s.connected){
    setBadge(view.isController ? 'ok' : 'warn',
      (s.port || '串口') + ' · ' + (s.baudRate || '') + (view.isController ? ' · 控制端' : ' · 监视端') + badgeSuffix());
  }else{
    setBadge('', '未连接', '串口未打开');
  }
  $('stRecv').textContent = fmtBytes(total);
  $('stBuf').textContent = fmtBytes(total) + ' / ' + fmtBytes(max);
  $('bufFill').style.width = Math.min(100, total / max * 100).toFixed(1) + '%';
  $('stChunks').textContent = String(stats.chunkCount || 0);
  $('stUp').textContent = fmtDur(s.uptimeMs || 0);
  $('stClients').textContent = String(s.clientCount || 0);
  renderPrivacy(view);
  updateConnectButton();   // 操作端口/连接状态变化 → 主按钮语义随之更新
  // "控制权 / 统计"两块是否出现由连接状态决定；集中在这里，换端口时也会被重画
  $('ctrlSec').hidden = !s.connected || view.isController;
  $('statsSec').hidden = !s.connected;
  updateSendUI(view);      // 未连接 / 监视端 → 发送按钮如实置灰
  updateLogUI(view);       // 没有任何输出 → 复制/保存日志置灰
}

// ============================ 可见性（仅本机可见） ============================
// 显示条件：本机访问 + 知道端口名（**连接与否都可以**）——
//   "仅本机可见"是关于这个端口对外暴露的策略，应该在连接之前就能先设好。
// 可操作条件：
//   · 端口没打开 → 本机随便设（服务端也只要求本机）
//   · 端口正在跑 → 必须是这一路的控制端（避免本机监视端改在跑端口的暴露状态）
// 注意：SSE 的 status 事件不带 audience/private 字段，所以这里要"记住"最近一次明确的值，
// 否则每次 SSE 推送都会把区块误判成非本机而隐藏（纯前端现象，服务端始终照常拦截）。
function activePortName(){
  const st = (cur && cur.status) || {};
  return (cur && cur.port) || st.port || $('ps').value || '';
}
/** 未连接（或还没拿到状态）的端口：查一次服务端的私有标记；GET /privacy 对远程一律 404 */
async function loadPrivacyFlag(view, port){
  if (!view || view.privacyLoaded === port) return;
  view.privacyLoaded = port;                 // 先占位，避免重复请求
  try{
    const r = await fetch(tk(B + '/privacy'));
    if (r.ok){
      const d = await r.json();
      view.privacyAudience = d.audience || 'local';
      view.privacyPrivate = !!(port && Array.isArray(d.private) && d.private.includes(port));
    }else{
      view.privacyAudience = 'remote';       // 远程拿不到这个接口
      view.privacyPrivate = false;
    }
  }catch(_){
    view.privacyAudience = view.privacyAudience || 'remote';
  }
  if (view === cur) renderPrivacy(view);
}
function renderPrivacy(view){
  const target = view || cur;
  if (!target) return;
  if (target !== cur) return;       // 只有活动端口驱动侧栏
  const st = target.status || {};
  const port = target.port || st.port || $('ps').value || '';
  if (target.privacyAudience === null && port) loadPrivacyFlag(target, port);   // 顺手把受众问清
  const isLocalAudience = target.privacyAudience === 'local';
  const show = isLocalAudience && !!port;
  $('privacySec').hidden = !show;
  $('privPort').textContent = port ? ('· ' + port) : '';
  if (!show) return;
  if (!target.connected && port) loadPrivacyFlag(target, port);
  const open = !!(target.connected && st.port);
  const canEdit = open ? !!target.isController : true;
  $('privChk').checked = !!target.privacyPrivate;
  $('privChk').disabled = !canEdit;
  $('privNote').textContent = canEdit
    ? (open ? '' : '该端口还没打开 —— 现在就设好，打开后对远程即不可见')
    : '需要本机控制权才能修改（先「申请控制」或「强制接管」）';
}
async function togglePrivacy(on){
  const port = activePortName();
  if (!port){
    toast('请先在上面的「端口」里选定一路', 'warn', 3000);
    $('privChk').checked = !on;
    return;
  }
  // 只有"正在跑的那一路"才要求控制权；未打开的端口本机可以直接设
  const open = !!(cur.connected && cur.status && cur.status.port);
  if (open && !cur.isController){
    toast('需要本机控制权才能修改可见性（先「申请控制」或「强制接管」）', 'warn', 3600);
    $('privChk').checked = !on;
    return;
  }
  try{
    const r = await fetch(tk(B + '/privacy'), { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ port, private: !!on, clientId: CID }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok){
      toast('设置失败：' + (d.error || ('HTTP ' + r.status)), 'err', 4000);
      $('privChk').checked = !on;
      return;
    }
    cur.privacyPrivate = !!on;                        // 未连接时没有状态可回填，这里直接记住
    toast(on ? `「${port}」已设为仅本机可见（断开 ${d.kicked || 0} 个远程连接）` : `「${port}」已对远程可见`, 'ok', 4000);
    renderPrivacy(cur);
    if (open) await refreshStatus();
  }catch(e){
    toast('设置失败：' + (e && e.message ? e.message : e), 'err', 4000);
    $('privChk').checked = !on;
  }
}
async function refreshStatus(){
  if (document.hidden) return;
  const view = cur;
  if (!view) return;
  try{
    const q = view.port ? ('/status?port=' + encodeURIComponent(view.port)) : '/status';
    const r = await fetch(tk(B + q));
    if (!r.ok) return;
    const s = await r.json();
    lastAudience = s.audience || lastAudience;
    renderStatus(view, s);
    reconcilePorts(s);
    if (s.connected && view === cur){
      setBadge(view.isController ? 'ok' : 'warn',
        (s.port || '串口') + ' · ' + (s.baudRate || '') + (view.isController ? ' · 控制端' : ' · 监视端') + badgeSuffix());
    }
  }catch(_){}
}

// ============================ 操作端口切换（下拉框即切换） ============================
// 可以同时开多路，但界面只保留【一个操作端口】：端口下拉框就是切换器。
// 选已打开的端口 = 只切显示（不重连、不断开别的端口）；选没打开的 = 打开它并切过去。
let lastAudience = null;        // 最近一次明确知道的访问来源（local / remote）
let openSetCache = new Set();   // 服务端当前在跑的端口（轮询刷新，供下拉标记/判断用）
let scanPorts = new Map();      // 最近一次 /ports 扫描结果：path -> 显示标签（热插拔自动增删用）
const openPortCount = () => new Set([...views.values()].map(v => v.port).filter(Boolean)).size;

/** 下拉里补一个端口项（记住基名，"运行中"前缀是叠加上去的） */
function ensurePortOption(port){
  const sel = $('ps');
  let o = [...sel.options].find(x => x.value === port);
  if (!o){
    o = document.createElement('option');
    o.value = port;
    o.dataset.base = port;
    o.textContent = port;
    sel.appendChild(o);
  }
  return o;
}
/** 下拉里标出哪些端口正在运行（● 前缀），一眼看出该切到哪一路 */
function syncPortOptions(open){
  const openSet = new Set(open || []);
  for (const o of [...$('ps').options]){
    if (!o.value) continue;
    if (!o.dataset.base) o.dataset.base = o.value;
    const text = (openSet.has(o.value) ? '● ' : '') + o.dataset.base;
    if (o.textContent !== text) o.textContent = text;
  }
}
/** 选择即切换操作端口：绝不在这里开端口 —— 打开是「连接」按钮的事 */
async function psChanged(){
  psUserPicked = false;
  const p = $('ps').value;
  if (!p){ updateConnectButton(); return; }
  if (isRunning(p)){
    const v = views.get(p);
    if (v && v.connected) activate(p);              // 已在跑且本页有视图：只换显示
    else attachExistingPort(p);                     // 别处开的端口：接上看，不调 /connect
    return;
  }
  // 没在跑的端口：只切过去当"当前操作端口"（显示未连接），要不要打开由用户点「连接」
  const v = activate(p);
  if (v && !v.status && !v.log) v.term.write('未连接：点「连接」打开 ' + p + '\r\n');
  updateConnectButton();
}

/** 某个端口现在是否在跑：以轮询到的服务端事实为准，其次看本页已知的视图状态 */
function isRunning(port){
  if (openSetCache.has(port)) return true;
  return [...views.values()].some(v => v.port === port && v.status && v.status.connected);
}
/** 给"已经在别处（MCP / 另一个页面）打开"的端口接上视图与两条通道：不调 /connect、不抢控制权 */
function attachExistingPort(port){
  const v = viewFor(port);
  v.connected = true;
  if (!v.status) v.status = { connected: true, port };   // 先按运行中画，真状态由 SSE 首帧修正
  connectSSE(v);
  connectWS(v, true);
  activate(port);
  toast('已切到 ' + port + '（这一路是别处打开的，本页只读监视）', 'info', 2600);
  return v;
}
/** 轮询同步：下拉里的运行中标记 + 页面上还没有操作端口时自动接上一路 */
function reconcilePorts(s, savedOverride){
  if (!s) return;
  const open = Array.isArray(s.openPorts) ? s.openPorts : [];
  const prev = openSetCache;
  openSetCache = new Set(open);
  // 有端口从"运行中"消失（典型：USB 串口被拔掉、别处关闭）：静默重扫一次，别让已拔掉的端口留在下拉里
  const lost = [...prev].some(p => !openSetCache.has(p));
  for (const p of open) ensurePortOption(p);
  syncPortOptions(open);
  if (lost) refreshPortOptions({ silent: true }).catch(() => {});
  // 兜底"打开即见"只在【用户从没选过端口】时生效：
  // 一旦有上次停留的端口（哪怕它没在跑），就以用户的选择为准，绝不改选到别路。
  const saved = savedOverride !== undefined ? savedOverride : savedActivePort();
  if ((!cur || !cur.port) && !saved && open.length === 1) attachExistingPort(open[0]);
}

/** 重新扫描系统串口并重建下拉：以服务端扫描结果 + /status 的 openPorts 为准，不把已拔掉的旧选项硬塞回来 */
async function refreshPortOptions(opts){
  const silent = !!(opts && opts.silent);
  const keep = $('ps').value;
  const r = await fetch(tk(B + '/ports'));
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const list = await r.json();
  // 扫描不到但仍在跑的端口（例如测试假串口）靠 openPorts 保留，以服务端事实为准
  try{
    const sr = await fetch(tk(B + '/status'));
    if (sr.ok){
      const st = await sr.json();
      if (Array.isArray(st.openPorts)) openSetCache = new Set(st.openPorts);
    }
  }catch(_){}
  const sel = $('ps');
  sel.innerHTML = '<option value="">-- 端口 --</option>';
  scanPorts = new Map();
  const seen = new Set();
  const add = (value, base) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    const o = document.createElement('option');
    o.value = value;
    o.dataset.base = base || value;
    o.textContent = o.dataset.base;
    sel.appendChild(o);
  };
  for (const p of list){
    const base = p.path + (p.manufacturer ? ' - ' + p.manufacturer : '');
    scanPorts.set(p.path, base);
    add(p.path, base);
  }
  for (const p of openSetCache) add(p, p);
  syncPortOptions([...openSetCache]);
  // 只有仍然存在的端口才保留选择；已拔掉的端口不再强行留在下拉里
  sel.value = seen.has(keep) ? keep : '';
  if (!silent) toast('串口列表已刷新（' + list.length + ' 个）', 'info', 1600);
  return list;
}

/** 把一次 /ports 扫描结果合并进下拉：新插上的自动出现、拔掉的自动消失（不弹提示、不动当前选择） */
function applyPortScan(list){
  const sel = $('ps');
  const next = new Map();
  for (const p of list) next.set(p.path, p.path + (p.manufacturer ? ' - ' + p.manufacturer : ''));
  for (const [path, base] of next){
    scanPorts.set(path, base);
    let o = [...sel.options].find(x => x.value === path);
    if (!o){
      o = document.createElement('option');
      o.value = path;
      sel.appendChild(o);
    }
    if (o.dataset.base !== base) o.dataset.base = base;
  }
  for (const path of [...scanPorts.keys()]){
    if (next.has(path)) continue;
    scanPorts.delete(path);
    if (openSetCache.has(path)) continue;      // 还在跑（例如测试假串口）就留着
    const o = [...sel.options].find(x => x.value === path);
    if (o) o.remove();
  }
  syncPortOptions([...openSetCache]);
  if (!sel.value && cur && !cur.connected) updateConnectButton();
}

// 端口列表 SSE：服务端统一扫描（/dev 事件 + 定时兜底），只在列表变化时推送；页面不再轮询 /ports
let portListEvents = null;
function startPortEvents(){
  if (portListEvents) return;
  const es = new EventSource(tk(B + '/events/ports'));
  portListEvents = es;
  es.addEventListener('ports', e => {
    try{
      const list = JSON.parse(e.data);
      applyPortScan(Array.isArray(list) ? list : []);
    }catch(_){}
  });
  // 断开由浏览器 EventSource 原生重连（服务端重连后会立即补发完整列表），不手动 close/重建
  es.onerror = () => {};
}

