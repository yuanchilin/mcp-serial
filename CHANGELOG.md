# 更新记录

> 本仓库从 2.6.0 起维护更新记录。更早的版本（2.1.x ~ 2.4.x）见 `git log` 与 git tag；
> npm 上的 `2.5.0` 未在本仓库留下对应提交或 tag（来源待查），故此处不追溯其内容。

## 未发布

**安全加固（Web 接口 / 认证）**
- **来源防护**：新增 Host 白名单（`localhost` / 回环 / 本机网卡 IP / 主机名，可用 `SERIAL_ALLOWED_HOSTS` 扩展）与 `Origin` 同源校验；Host 非法或 `Origin` 跨站的请求（含 WebSocket 握手）一律 403/1008 拒绝，防 DNS rebinding 与浏览器跨站请求直达本机接口；Host 白名单结果缓存 30s（环境变量变化立即失效）
- **移除通配 CORS**：不再下发 `Access-Control-Allow-Origin: *`，OPTIONS 仅返回 204
- **登录加固**：密码与 token 比较改为 SHA-256 摘要 + `timingSafeEqual` 恒时比较；`/api/login` 按 IP 限速（60 秒内失败 5 次锁 60 秒，返回 429 + `Retry-After`）；支持 `SERIAL_TRUST_PROXY` 启用后按 `X-Forwarded-For` 第一项隔离限速
- **会话 Cookie**：登录成功写 `HttpOnly; SameSite=Strict` 会话 Cookie，登录页不再把 `?session=` 放进 URL；旧 `?session=` 兼容保留（页面顺手写入 Cookie）；`SERIAL_WEB_MAX_SESSIONS`（默认 256）限制会话总数，超限淘汰最老会话，过期会话签发时清理
- **令牌去 URL**：`?token=` 打开页面会 302 换取 HttpOnly 会话 Cookie 并去掉 URL 里的 token（避免留在历史/Referer/日志），前端 `viewer.js` 不再把 token/session 拼进请求 URL；API 客户端仍兼容 Bearer / `?token=` / `?session=`
- **修复 `SERIAL_WEB_TOKEN` 绕过**：未设密码时远程不带 token 也会被放行的问题已修复；同时配置密码与 token 时满足其一即可
- 启动时若未设置密码/令牌会打印醒目警告

**串口收发性能与可靠性**
- **串口数据聚合推送**：SSE/WS 推送改为 16ms 窗口内合并小包（累积 4KB 立即 flush），状态/控制事件前先 flush 保证顺序
- **`serial_send` 去轮询**：改为数据到达事件驱动（`line/marker/regex/length` 立即判定结束；`timeout` 模式按静默窗口重置计时），不再每 50ms 轮询缓冲
- **RingBuffer 按 UTF-8 字节计数/偏移**：`totalBytes`、容量裁剪、`agentReadOffset` 与 `getSince` 均按字节；每块记录绝对起始偏移，`getSince` 二分定位且仅起始块需要字节切分，字符中间截断不产乱码
- **慢客户端背压**：单客户端 WS `bufferedAmount` / SSE `writableLength` 超过 4MB 积压时断开该客户端（含历史回放路径），不影响其他客户端
- 修复 `serial_send` 写入失败回调抛异常逃逸导致 Promise 永不 settle；修复 `splitCompleteUTF8` 连续后续字节 >4 时无限暂存；修复 `/connect` 在无控制端时误返 403、`/request-control` 未注册 clientId 假成功并挂 10s 定时器

**XMODEM 接收方向（设备 → PC，新增）**
- 新增 `XmodemReceiver` 引擎：周期发握手字符（`crc` 发 `'C'` / `checksum` 发 NAK），块长按帧头 SOH/STX 自动识别 128/1024；校验错误或超时回 NAK 重传、重复块去重、块号 255→0 回绕、块号不连续发 CAN 中止；收到 EOT 回 ACK 结束，`trimPad`（默认开）去掉末尾连续补位字节（默认 0x1A）；支持取消、`handshakeMs=0` 一直等、`maxRetries=0` 不限重试
- 新增 `POST /xmodem-receive`（仅控制端；成功返回原始字节下载与 `X-Xmodem-*` 元数据头，失败 502 JSON）；`/xmodem-cancel` 发送/接收通用
- 新增 MCP 工具 `serial_xmodem_receive`（接收并保存到本地 `path`）
- Web 侧栏新增 XMODEM 接收子组（校验方式 + 独立的「一直等」+「XMODEM 接收…」按钮，进度/下载/取消/按角色置灰）
- 修复 XmodemSender/Receiver 构造时显式 `undefined` 覆盖默认参数的问题（`timeoutMs` 等）

**前端交互与视觉**
- 侧栏「发送文件」卡片重组为「文件传输」：直接发送 / XMODEM 发送 / XMODEM 接收三个子组，接收使用自己的「一直等」选项；长说明收进可折叠区，侧栏更紧凑
- 传输期间所有发起/参数控件统一置灰（修复传输中 SSE 状态刷新把按钮重新点亮的问题）；取消按钮文案随方向显示「取消发送 / 取消接收 / 取消传输」；接收进度改为不确定进度条；失败时进度百分比显示「失败」
- 修复端口下拉提示文案（明确未运行的端口只切换、需点「连接」才打开）
- 修复已连接的串口被拔掉（异常断开）后仍残留在端口下拉/运行集合的问题：服务端在异常断开时清理失效会话并中止传输，前端收到断开后静默重扫端口列表、移除已不存在的端口并清除「●」运行标记（轮询保持常驻）
- 端口列表支持热插拔自动刷新：服务端统一监听（Linux/WSL 监听 `/dev` 事件即时触发，Windows 500ms 轮询兜底）并通过 `GET /events/ports` SSE 推送列表变化；页面不再各自轮询 `/ports`，同样移除侧栏手动「刷新」按钮
- 消除浏览器控制台 `net::ERR_ABORTED /events` 与 400 重试噪音：无端口时不建立 SSE；端口关闭/拔掉时服务端结束 SSE 流，`/events` 对浏览器 EventSource 的重连返回 204 让其安静停止；同端口 SSE 连接复用不再 close 重建，交给 EventSource 自带重连
- 视觉升级：顶栏品牌徽标与字号分段按钮、侧栏分组图标、开关式复选框、自定义下拉箭头、卡片顶部高光与分层阴影、主按钮渐变发光、进度条/弹窗/Toast 精修，四套主题同步扩展变量（护眼/高对比也保持一致质感）

**架构拆分与工程化**
- **服务端模块化**：`web-server.ts` 拆分为入口（325 行）+ `src/web/`：`http-utils.ts`（错误/请求体/受众/寻址）、`security.ts`（来源防护+认证）、`handlers.ts`（路由处理）、`mcp-http.ts`（`/mcp`）
- **前端脚本拆分**：`viewer.js` 拆为 `src/viewer/01-*.js` → `07-*.js` 七个分片，`scripts/build-assets.mjs` 在构建时按文件名顺序拼接并内联 CSS/JS 生成自包含 `build/viewer.html`；`viewer-html.ts` 未构建回退也支持拆分源
- **ESLint**：引入 ESLint 10 扁平配置（`eslint.config.js`，含 typescript-eslint），新增 `npm run lint` 并加入 CI 独立 job；修复 `xmodem.ts`、`viewer` 等已存问题
- **行尾统一**：`.gitattributes` 改为 `* text=auto eol=lf`，避免 Windows 下 CRLF/LF 混用与 `git add` 换行警告；`ENVIRONMENT.md` 同步该约定及 Node ≥ 20、构建脚本/Lint 规范
- **测试**：新增安全加固、RingBuffer/回归、聚合与事件驱动、MCP 工具层、MCP HTTP 协议级、XMODEM 接收引擎/HTTP/MCP 等测试；单元测试 50 → 94 个

## 2.6.3

- 文档与工具参数描述脱敏：将 XMODEM `gapMs` 说明中的具体芯片平台名称改为通用表述，行为与功能不变

## 2.6.2

**日志：重复拒绝限流（治"刷屏"）**
- 页面在串口未打开时会按固定间隔重试（WS 每 1.5s、SSE 每 2s），服务端原先**逐条** `console.error("[WebServer] WS 拒绝连接: …")` —— 重启后串口尚未打开的那段时间，两个页面几分钟就能刷出上千行，真正的故障被淹没
- 新增 `src/log-throttle.ts` + 环境变量 `SERIAL_REJECT_LOG_MS`（默认 **30000**，`0` = 恢复逐条）：同一（前缀, 原因）**首次立刻打印**，窗口内其余只计数，窗口结束补一行 `同类拒绝另有 N 次（30s 内已静默）`；不同原因各算各的
- 生效点：`WS 拒绝连接` 的两处（远程私有端口 / 端口未打开或未指定）。新增 `test/log-throttle.test.js` 4 个用例

**XMODEM：等 ACK 时忽略对端的 `'C'` ping（修"第 1 块成功、随后 CAN"）**
- 根因：`waitControl()` 把 `'C'` 也当成有效应答 —— 这是**握手阶段**才需要的语义。接收端在等下一块时会**周期性 ping `'C'`**，发送端于是误判"没收到 ACK" → **重传同一块** → 对端收到重复块号 → **CAN 中止**
- 典型症状：`sentBytes` 恰好一个块、`retries` ≥ 1、几百毫秒内 CAN，**且与块间间隔无关**（15 / 30 / 80 ms 三个值表现完全一致 —— 这也正是排除"间隔不够"的依据）。旧代码在"每个 ACK 前 ping 一次 'C'"的假接收端上会重传 45 次
- 修法：`waitControl(timeoutMs, acceptCrc = true)` —— 等块 ACK 与 EOT ACK 时传 `false`，只认 `ACK/NAK/CAN`；握手阶段保持 `true`
- 新增用例：`test/xmodem.test.js` 的假接收端在每个 ACK 前 ping 一次 `'C'`，断言"传完且 0 重传"

**XMODEM：`gapMs` 帧间间隔（可选旋钮）**
- `gapMs`（毫秒，默认 `0`）：每写一帧（数据块或 EOT）之前先等这么久，**第 1 帧也算**。给"对帧到达时机敏感"的设备用（对端在等数据期间会一直发握手字符，所以第 1 帧前等一下不会错过握手窗口）
- **间隔期间取消立刻生效**：`gapMs` 的等待与取消信号竞速 —— 不会"点了取消还要干等满一个间隔"（`gapMs` 最大 5s，否则取消最坏要等 5 秒才停，与 2.6.1 的"立刻取消"冲突）
- 生效面：`XmodemOptions.gapMs`（引擎）→ `POST /xmodem-send?...&gapMs=`（HTTP）→ `serial_xmodem_send` 的 `gapMs`（MCP 工具）
- 用例：`test/xmodem.test.js` 覆盖"每帧写前都有间隔（含第 1 帧）、数据仍完整"、"`gapMs=0` 不引入额外等待"与"间隔中取消要立刻停"
- `SERIAL_REJECT_LOG_MS` 设成**空串**时按默认 30s 处理（不再是"空串被当成 0 → 静默关掉限流"）

## 2.6.1

**XMODEM：一直等 + 立刻取消**
- **「一直等」**：`handshakeMs=0` 不再握手超时、`maxRetries=0` 单块无限重传；页面复选框「一直等（直到对端回应，或我点取消）」默认勾选 —— 一直传到对端回应、传完，或被取消为止
- **取消即时生效**：`/xmodem-cancel` 直接唤醒正在等应答的那一块（实测 6 ms 内结束，不再枯等到本块 3s 超时）；页面点「取消发送」按钮立刻变「正在取消…」并收起进度框
- 传输进度只推给该端口的**控制端**页面：监视端不再出现发送进度框，别人传完 / 失败 / 取消都不会在监视端留下「发送失败」的残留提示；XMODEM 模式、「一直等」、取消按钮同样按角色置灰

**Web 界面**
- 侧栏改为**卡片式分组**，设置面板与窄屏抽屉**都可拖拽调宽**（200 ~ min(560px, 50vw)，宽度记忆在 localStorage）
- 窄到 200px 时按钮自动换行不溢出；宽屏下「操作」一组按钮（复制 / 保存日志 / 清屏 / 载入历史缓冲）用 `auto-fit` 网格并成一行

## 2.6.0

**多串口并存（一个进程多路，互不干扰）**
- 每路独立持有：串口、环形缓冲区、读游标、控制端、可见性、客户端集合与统计
- 寻址规则：数据类操作必须显式 `port`；省略时只有"恰好一路已打开"才放行，多路直接报错并列出候选（绝不静默发错口）
- `serial_stop` 必须指定 `port`，要全关需显式 `all: true`；`SERIAL_PORTS="COM3@115200,COM5@9600"` 可一次开多路

**端口可见性（仅本机可见）**
- 本机且持有该端口控制权时可将端口设为私有：远程侧**连存在性都不暴露**（列表 / 状态 / 订阅 / 操作一律 404）
- 按端口落盘（默认 `%APPDATA%\mcp-serial\private-ports.json`，可用 `SERIAL_PRIVATE_FILE` 覆盖）

**Web 界面**
- 只保留一个"操作端口"，用侧栏**端口下拉即切换**：不重连、不断开别的路，也不会替用户打开没在跑的端口（下拉里 `●` 标出正在运行的端口）
- 发送前**固件体检**：识别 Intel HEX / Motorola SREC / 裸二进制，给出数据量、记录条数、地址范围与段/空洞、逐行校验、入口地址（HEX 03/05、SREC S7/S8/S9）；有校验或格式错误时发送前必须确认一次
- 按钮按状态置灰：发送类控件（含分块 / 块间延时）随角色与内容置灰，「复制 / 保存日志」在无内容时置灰，「载入历史缓冲」在未连接时置灰
- 「清屏」是纯窗口行为：终端默认**不再自动回放**历史（新窗口 / 刷新后从空开始），要看服务端缓冲历史点「载入历史缓冲」（WS `&replay=1`）
- 「仅本机可见」**可以在连接之前先设**：端口还没打开时本机即可设置（打开后对远程即不可见），已打开的那一路才要求是该端口的本机控制端
- **XMODEM 传输（发送方向）**：页面「XMODEM 发送…」（模式 auto / CRC / 校验和 / 1K）+ MCP 工具 `serial_xmodem_send`；逐块等 ACK、超时或校验错自动重传（默认 3s / 10 次）、末块 0x1A 补位、1K 连续被 NAK 自动退回 128B、EOT 自动重发；进度（块号 / 重传 / 速率）经 SSE `xfer` 实时推送并可取消。同一端口同时只允许一个传输，传输期间普通 `/send`、`/send-file` 返回 409（避免两条字节流互相污染）
- 控制权申请 / 强制接管 / 应答均按端口寻址（多路下省略端口会被服务端拒绝）

**依赖与工程**
- MCP SDK 升到 v2（`@modelcontextprotocol/server` / `@modelcontextprotocol/node` 2.0.0 + zod 4），远程传输改为 Streamable HTTP（`/mcp`），**运行要求 Node ≥ 20**
- `engines.node` 由 `>=18` 修正为 `>=20`；提交 `package-lock.json`，CI 使用 `npm ci`
- CI：Node 20/22/24 矩阵 + Windows 一份，跑单元测试、真实启动自检（断言横幅版本号 == package.json）与端到端 UI（chromium）
- CD：两条通道 —— 打 `v*` tag 触发 **GitHub Release**（附可直接安装的 `.tgz`，不需要任何个人凭据）；npm 官方发布为**手动触发**（`publish.yml`），认证走 **npm Trusted Publishing（OIDC）**，不用长期 token
