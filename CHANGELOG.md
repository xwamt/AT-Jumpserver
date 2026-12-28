# 更新日志 (Changelog)

所有关键版本的更新记录都将在此文档中记录。

---

## [v0.2.4] - 2026-12-28

**JumpServer v4.x MFA（OTP）全链路适配、交互式图形验证码面板、前缀 Cookie 隔离与旧版非 MFA 兼容性修复。**

### 核心改进
- **MFA（OTP）全链路适配**：支持 JumpServer v4.x REST 3 步 MFA（`200` `error: "mfa_required"` → `POST <data.url>` 提交 `{ type, code }` → `201` 重试 `/auth/` 获取 Bearer Token），兼容 `400/403` 状态码与旧版 `mfa_code` 重试；为配置面板 **Test Connection** 补接 `promptMfaCode`；支持 Web 表单 `/core/auth/login/guard/` → `/core/auth/login/mfa/` 重定向链与动态 `mfa_type` 下拉选项解析；新增串行化 MFA 弹窗队列（`src/utils/mfaPrompt.ts`）防止多弹窗重叠互取消；后台 `ensureWebSession()` 默认非交互，避免静默预热误弹窗。
- **交互式图形验证码 Webview 面板**：新增 `JumpServerCaptchaPanel`，当 Web 登录页包含 `captcha_0` / `captcha_1` 时由扩展宿主拉取验证码图片并以 `data:` URI 传入严格 nonce CSP 的 Webview 展示，支持点击图片或按钮调用 `/core/auth/captcha/refresh/` 刷新；验证码/密码被拒时清理预登录 Cookie 并提示明确错误。
- **前缀 Cookie 支持、隔离、脱敏与密码加密兼容**：全面兼容 `jms_sessionid`、`jms_csrftoken`、`SESSION_COOKIE_NAME_PREFIX`；REST 登录使用独立临时 Cookie Jar 且携带 `Authorization` 头的响应不写入 Web 会话 Jar，防止匿名会话覆盖 KoKo 登录 Cookie；日志脱敏正则补齐带前缀 Cookie；Web 登录恢复**明文密码优先**，仅在非 3xx 且存在 `jms_public_key` Cookie（无验证码）时自动以 `RSA PKCS#1 v1.5 + AES-128-ECB (ZeroPadding)` 重试，兼顾 v4.4.0 与旧版非 MFA 堡垒机；补充脱敏 Web 登录诊断日志。
- **JumpServer v4.x 普通用户与连接修复**：`refreshBastion()` 在发起网络/MFA 请求前立即刷新资产树，保存堡垒机后立刻显示在侧边栏；非管理员账号访问 `/api/v1/orgs/orgs/` 双重 `403` 时自动回退读取 `/api/v1/users/profile/`（`workbench_orgs` / `console_orgs` / `audit_orgs`，优先过滤 root/global）或 `/api/v1/orgs/orgs/current/`；SSH/Telnet/K8s/SFTP 的 `connection-token` 优先传 `account.alias`，遇到 `400 perm_account_invalid` 时自动回退 `account.id`。
- **文档与测试**：更新 `README.md` 与中文 l10n（`zh-cn`/`zh-hans`/`zh`）；新增 `passwordCrypto`、`mfaPrompt`、`JumpServerCaptchaPanel` 等单测并补充 REST/Web MFA、Cookie 隔离、组织回退、别名回退与非 MFA 兼容回归用例（67 个测试文件 / 888 条用例通过）。

---

## [v0.2.3] - 2026-12-08

**项目优化计划 v2 落地 + MCP Hub `@at-series/mcp-hub@^0.4.0` 升级：跨插件活动目标发现、连接稳定性、JumpServer 5.0 鉴权与工程卫生全面提升。**

### 核心改进
- **MCP Hub `^0.4.0` 与跨插件目标摘要 (`GET /health.targets`)**：升级 `@at-series/mcp-hub` 至 `^0.4.0`，在 `BridgeServer` 中基于内存终端会话实时上报轻量级 `targets` 摘要并在焦点/连接状态变更时主动刷新，支持 Agent 通过 `at_list_targets` 直接发现已连接的 SSH / MySQL CLI / Redis CLI 终端会话（全程无远端网络 I/O，不落盘，严格遵守 `allowBackgroundAccess` 授权门禁）；同时同步继承 `0.4.0` 的目标感知工具路由、`at_search_tools` 多词匹配、僵尸注册文件清理与目录权限 `0700` 加固。
- **终端连接就绪门控**：只有收到 KoKo `CONNECT` 并完成 `TERMINAL_INIT` 后才标记 `connected`；新增握手超时保护，避免半开连接吞掉首条命令。
- **SFTP 账号与数据安全**：SFTP 懒加载继承终端选中账号与 `@INPUT` 内存凭据；预览缓存按连接隔离；远程编辑冲突检测穿透 1.5s 列表缓存，关闭未同步编辑器增加防丢改确认。
- **JumpServer 5.0 与企业鉴权**：`connect-ticket` / `client/versions` 支持 401 Bearer 自动续签；新增 Access Key HTTP Signature（`Authorization: Signature ...`）与 MFA OTP 输入兜底，密码模式默认兼容；补充 K8s / Telnet Web CLI 资产入口。
- **缓存与凭据生命周期**：清理删除堡垒机后的孤儿 Web Session Cookie，5.0 Cookie-less 握手后清理旧 Cookie；资产详情缓存增加 5 分钟 TTL；不支持的连接令牌复用不再重复发送无效 PATCH。
- **性能与前端**：SFTP 有界读取达到 `maxBytes` 后跳过 Base64 解码，目录缓存改为 128 条 LRU；多堡垒机资产/节点缓存拆分至 `globalStorageUri` 并支持单堡垒机局部刷新；修复 Webview 语义高亮跨 UTF-8 分片乱码与连接状态灯矛盾。
- **MCP 与工程**：加固 Shell here-doc/续行、MySQL `\G`/表格边框、Redis 引号 ECHO 标记；`deactivate()` 异步等待 Bridge 注销；`JumpServerClient.ts` 拆分至 650 行以内；补齐 i18n、构建 `.map` 清理与 CI 门禁。

---

## [v0.2.2] - 2026-11-20

**JumpServer 5.0 协议与账号体系全面对齐、稳定性深度加固及界面交互与性能升级！🚀**

本版本在合并 `v0.2.1`（CSRF 防护与重连交互）的基础上，重点完成了 **JumpServer v5.0 协议适配**、**终端/SFTP 核心稳定性修复**、**资产与文件树体验优化**、**大资产库/大文件流式性能优化** 以及 **代码模块化拆包重构**。

### 🌟 本次更新内容

#### 1. JumpServer 5.0 协议与账号体系对齐
- **动态连接方式协商**：对接 `/api/v1/terminal/components/connect-methods/` 并缓存 30s，支持 `web_cli`、`db_client`、`web_sftp` 自动匹配，同时补全 **MariaDB** 协议映射；遇到本地客户端 / Applet / Virtual App 等不支持模式时给出清晰提示。
- **KoKo 5.0 能力探测与无 Cookie 握手**：通过 `client/versions` 探测 KoKo 能力（404 自动兼容旧版本并隔离缓存），新增实验性配置项 `jumpserverManager.kokoBearerHandshake` 支持在 5.0 WebSocket 握手直传 Bearer（遇 401 自动回退至 Ticket 认证）。
- **多账号与别名账号模式**：统一解析托管账号与别名账号（`@USER`、`@INPUT`、`@ANON`、`@ALL`、`@SPEC`），支持 `@INPUT` 弹窗录入凭证；新增多账号偏好记忆，左键点击自动复用上次账号，右键点击 **「连接资产」** 可随时弹窗重选账号。
- **终端与 SFTP 令牌复用安全降级**：终端建连后将可复用连接令牌共享给同资产 SFTP 会话以加速打开，当复用令牌握手失败时自动降级重新走 `web_sftp` 建连流程。

#### 2. 核心稳定性与缺陷修复
- **终端首屏尺寸与重连一致**：修复会话建立前丢失 `resize` 导致首屏固定 `80x24` 的问题，并在重连后保留上一次视口行列数。
- **状态栏结构化状态与中文断连识别**：新增结构化状态同步，准确识别中文及各类英文断连文案（红/黄/绿灯与重连按钮状态不再误判），右侧显示当前资产地址与协议标签，并支持编辑器设置（字号、字体、回滚行数、语义高亮、空闲断开时间）实时热更新。
- **SFTP 心跳保活与断连自动重建**：新增 20s/15s WebSocket `ping/pong` 心跳（`unref` 定时器）防止代理空闲断流；连接失效后再次浏览或传输时自动清理旧会话并无缝重连。
- **配置变更缓存联动清理**：保存或删除堡垒机、切换 `kokoBearerHandshake` 时同步失效 `JumpServerClientPool` 与 KoKo 能力探测缓存。
- **并发与资源清理修复**：修复 SFTP 编辑状态栏隐藏定时器竞态，将同步文件 stat 替换为异步 `node:fs/promises`；清理已完成的 MCP `terminalQueues` 内存条目并响应 `onDidRemoveContext`；补齐堡垒机行内菜单图标，解决悬停长文案遮挡域名的问题。

#### 3. 界面、命令与交互体验优化
- **命令面板与全局快速直连**：隐藏无上下文的树专属右键命令，使用 `JumpServer: 连接终端`（`jumpserverManager.connect`）时弹出全量缓存资产 QuickPick，支持按名称/IP/堡垒机/分组搜索直连。
- **资产树图标与右键菜单精简**：为堡垒机、空节点、分组、SSH、MySQL、Redis 与不支持资产提供清晰 `ThemeIcon` 体系；将资产右键连接菜单精简为 **「连接资产」** / **`Connect Asset`**，避免截断。
- **SFTP 文件树高频操作补全**：点击“待连接”占位行直接刷新并懒加载建立 SFTP；单击文件直接触发只读预览；新增 **跳转到路径**、**新建文件** 与目录右键 **在终端中打开目录**（自动向当前 SSH 终端输入转义后的 `cd`）。
- **配置面板体验升级**：补充 URL/组织 ID/密码占位与留空提示，新增内联 **测试连接** 按钮与请求中防连击禁用状态，不落盘即可预检连通性与可访问组织。

#### 4. 性能与工程架构演进
- **大资产库树节点索引缓存**：`JumpServerTreeProvider` 按刷新周期构建 `BastionTreeIndex` 索引映射，消除深层目录展开时重复过滤遍历全量资产的开销。
- **SFTP 4 MiB 流式分块上传**：`JumpServerSftpSession.uploadFromFile` 使用 `open()` + 固定 4 MiB 复用缓冲区逐片读取并上传，避免大文件一次性读入内存导致峰值暴涨。
- **工程卫生与模块化拆分**：加固 `nls.test.ts` 未用键与危险 payload 守卫、清理冗余 l10n 测试条、移除 `package.json` 重复拷贝脚本；将 `JumpServerClient.ts`（拆出 `cookieJar.ts`、`assetNormalizer.ts`、`tokenPayload.ts`、`kokoEndpoints.ts` 并保留重导出）与 `extension.ts`（拆出 `src/commands/{bastionCommands,assetCommands,sftpCommands,mcpCommands}.ts`）模块化拆分，继续严格保持 `dist/extension.js`、`dist/mcpRuntime.js` 与 `dist/policy-runtime.js` 拆包隔离。

---

## [v0.2.1] - 2026-10-16

**CSRF 鉴权防御修复、终端会话快捷重连与交互文案精简！⚡️**

本版本主要修复了在特定网络或反向代理环境下 JumpServer REST API 携带会话 Cookie 触发 Django CSRF 403 拦截的问题；同时在终端标签页中新增了一键重连按钮，优化了超时或断开连接后的交互体验，并精简了资产右键菜单文案。

### 🌟 核心特性与修复

#### 1. JumpServer REST 请求 CSRF 拦截修复 (CSRF & Auth Header Hardening)
- **Session Cookie 隔离**：针对 Bearer Token / Signature 认证的无状态 REST API，避免盲目注入 Web 会话 Cookie，杜绝 Django REST Framework 误切换为 `SessionAuthentication` 导致的 CSRF 校验失败。
- **安全请求头补齐**：统一为 JumpServer HTTP 请求注入 `Referer`（指向服务根路径）和 `Origin` 请求头，并在需要 Cookie 时自动补齐 `X-CSRFToken`，解决 HTTPS 下因缺少 Referer 导致的 `HTTP 403: CSRF Failed` 错误，告别重启 IDE 才能恢复连接的限制。

#### 2. 终端标签页快捷重连 (Terminal Reconnect Action)
- **Webview 头部一键重连**：终端顶部状态栏新增 `[ 🔄 重新连接 ]` 按钮，当会话超时或断开连接时自动高亮主按钮色，点击即可快速重新建立会话，无需关闭并重新打开标签页。
- **防重复触发保护**：重连中自动禁用重连按钮并呈现旋转动画，状态清晰明确。
- **编辑器标签栏联动**：在活动终端标签页右上角贡献快捷操作图标 `$(sync)`，与 Webview 内部重连保持联动。

#### 3. 资产菜单文案优化 (Menu Label Simplification)
- **菜单文本简化**：将资产树右键菜单中的“JumpServer: 设置资产信任级别”精简为“设置信任模式”。

---

## [v0.2.0] - 2026-08-31

**命令策略体系集成、全链路性能大幅提速与 0.2.0 正式发布！⚡️**

本版本正式引入 **AT Series 命令策略与资产信任体系**，对 AI Agent 及终端操作实现精细化安全守护；同时对 JumpServer 连接会话、SFTP 传输协议、MCP Bridge 心跳机制及前端终端渲染进行了全链路深度性能优化，大幅降低操作延迟与系统资源开销。

### 🌟 核心特性与功能亮点

#### 1. 命令策略与资产信任体系 (Command Policy & Asset Trust)
- **命令策略运行时集成**：深度集成 `@at-series/command-policy`，为 JumpServer 运维操作提供统一的规则校验与命令拦截引擎。
- **资产信任覆盖层 (Asset Trust Overlay)**：支持区分受信任资产与普通资产，细化安全防御粒度。
- **执行工具安全门禁 (Tool Trust Gating)**：
  - 对 `jumpserver_ssh_execute_command`、`jumpserver_mysql_execute_sql` 和 `jumpserver_redis_execute_command` 三大执行工具统一接入策略判断。
  - 只读及白名单安全操作自动放行，敏感写操作与高危指令强制二次确认，兼顾 AI 自动化效率与生产安全底线。

#### 2. JumpServer 会话与连接全链路提速 (Connection & Session Performance)
- **HTTP 连接池复用 (Keep-Alive Agent)**：REST API 全面启用持久连接复用，消除频繁创建 TLS 握手开销。
- **KoKo 会话持久化与并行连接**：优化 KoKo WebSocket 握手流程，持久化认证会话，连接耗时从数秒级优化至毫秒级。
- **并发请求去重与防抖**：合并处理中的 in-flight 资产详情与组织请求，避免短时间重复查询。
- **及时断开与套接字垃圾回收**：及时清理丢弃无效与超时的 in-flight 套接字，防止资源泄露。

#### 3. SFTP 传输与文件操作深度优化 (SFTP Performance & Protocol Enhancements)
- **大文件分块上传与流控**：SFTP 上传支持动态分块传输，提升大文件传输吞吐并降低内存占用。
- **指令执行串行化**：严格保证底层 SFTP 指令的时序安全性，杜绝并发调用导致的协议错乱。
- **工作目录隔离保护**：修复 MCP 文件浏览操作意外改变 SFTP 当前工作目录 (`cwd`) 的问题。
- **草稿流复用与旁路刷新**：远程文件编辑直接复用预览阶段已拉取的字节流，支持缓存旁路（Cache-Bypass）手动强制刷新。

#### 4. MCP Bridge 与心跳优化 (MCP Bridge & Hub Synchronization)
- **MCP Hub 依赖升级**：全面升级至 `@at-series/mcp-hub@0.3.3`。
- **空闲同步与心跳防抖**：目标无变更时跳过冗余 Hub 同步；优化 Bridge 强制写盘心跳机制（1分钟保活周期），避免触发无谓的文件监听重绘。
- **过期 Bridge 自动 GC**：自动检测并清理失效的 stale bridge 实例与残留数据。

#### 5. UI 与终端渲染性能优化 (UI & Terminal Rendering Optimization)
- **精简资产解析缓存**：移除无用的资产 Raw Cache，配置保存改为完全非阻塞异步处理。
- **增量 Marker 扫描**：命令输出截获算法升级为增量扫描匹配，大幅降低长输出场景下的 CPU 占用。
- **CSS 斑马纹渲染**：使用原生 CSS zebra 替代复杂 DOM 计算，显著提升资产列表与终端滚动流畅度。

---

## [v0.1.9] - 2026-08-21

**多堡垒管理与连接加速发布！🚀**

本版本支持在同一资产树中管理多台 JumpServer，并对齐 REST 登录、组织与分页行为。同一堡垒上的后续连接复用 Bearer 与 KoKo 会话；SSH 连接只绑定 Files 视图，首次刷新才打开 SFTP。

### 🌟 核心特性与功能亮点

#### 1. 多 JumpServer 堡垒
- **独立配置与校验**：新增、编辑、删除、刷新与校验均可针对单台堡垒，资产树按堡垒根节点分组。
- **显示名与组织**：配置表单可保存显示名；校验/刷新前选择组织，空 org 不再静默混合同一账号下的多组织资产。
- **MCP 资产归属**：MCP 资产列表带 `bastionId`，Agent 工具按堡垒创建客户端。

#### 2. JumpServer REST 对齐
- **密码登录回退**：JSON 认证未返回 token 时改用 `application/x-www-form-urlencoded` 再试一次。
- **401 与 403 分流**：仅 HTTP 401 刷新 Bearer；403 视为无权限，不再当作过期登录。
- **分页与节流**：跟随资产/组织列表的 `next` 与 count/offset，429 时按 JumpServer 提示等待后重试。
- **错误体与 Date**：解析 API `detail`，REST 请求带 RFC 1123 `Date` 头。

#### 3. 连接加速与延迟 SFTP
- **堡垒客户端池**：同一 `bastionId` 复用 `JumpServerClient`（Bearer + Cookie），密码变更才重建。
- **登录串行化**：并行 connect 只跑一次 REST Bearer 与一次 KoKo 表单登录；非登录页 302 视为已认证。
- **预取与缓存**：树选中预取资产详情；KoKo smart endpoint 的 host/port 按客户端缓存。
- **会话 Cookie 优先 WebSocket**：已有 `sessionid` 时先开终端/SFTP 套接字，握手失败再 HTML warmup。
- **SSH 不再自动开 SFTP**：Files 显示待连接占位，工具栏 Refresh 才建立 SFTP 会话。

#### 4. 质量与本地化
- **中文语言别名**：`zh-hans` / `zh` 与 `zh-cn` 语言包保持一致，Antigravity 等 fork 不再回落到英文。
- **连接步骤日志**：Output 通道记录 client 创建/复用、Bearer login/reused、warmup 与终端连接耗时（不含 token URL）。

---

## [v0.1.8] - 2026-08-18

**VS Code 官方标准国际化 (l10n) 与中英文双语支持发布！🌐**

本版本主要为 AT JumpServer Terminal 扩展引入了完整的 **VS Code 官方多语言架构 (l10n)**，支持中英文双语无缝自适应切换，覆盖扩展清单、资产树、SFTP 会话传输、配置面板与终端状态提示。

### 🌟 核心特性与功能亮点

#### 1. 官方标准国际化架构 (`vscode.l10n` & `t()`)
- **VS Code 原生多语言支持**：引入 `vscode.l10n` 官方机制与轻量 `t()` 包装函数，内置缺失回退与动态参数插值能力。
- **扩展清单本地化 (NLS)**：全面重构 `package.json`，命令标题、视图名称、配置描述与右键菜单全量接入 `%atJumpServer...%` 占位符，提供 `package.nls.json` 与 `package.nls.zh-cn.json`。
- **运行时语言包**：新增 `l10n/bundle.l10n.zh-cn.json` 运行时语言包，中英文环境无缝切换，无需重启扩展。

#### 2. JumpServer 资产、终端与 SFTP 流程全面本地化
- **资产树与操作交互**：资产节点工具提示、复制 IP、终端连接提示、断开重连及不支持协议警告全量支持多语言。
- **SFTP 文件生命周期**：文件上传、下载、预览、远程编辑同步、目录新建、删除与重命名对话框全面接入本地化。
- **安全拦截与守护提示**：大文件流式传输保护、二进制文件编辑拦截与警告弹窗中英文自适应。
- **配置与终端面板**：JumpServer 实例配置表单（`JumpServerConfigPanel`）与终端状态面板（`TerminalPanel`）文案及校验错误本地化。

#### 3. 质量与测试工程化
- **新增国际化单元测试**：引入 `test/i18n/nls.test.ts` 与 `test/i18n/t.test.ts`，验证 NLS 字典完整性与运行时翻译回退，全套 424 个测试用例全部通过。

---

## [v0.1.7] - 2026-08-17

**JumpServer Redis 终端支持与 Redis MCP 命令执行正式发布！🎉**

本版本主要为 AT JumpServer Terminal 扩展引入了完整的 **Redis 资产终端会话** 与 **AI Agent Redis MCP 工具调用** 支持，并重构了终端统一上下文协议，全面增强了 Redis 操作的安全防护机制。

### 🌟 核心特性与功能亮点

#### 1. Redis 资产识别与终端直连 (Redis Terminal Connection)
- **协议与资产自动识别**：扩展 JumpServer 资产分类体系，支持识别 `redis`、`redis_cluster` 等协议资产。
- **动态连接 Token 生成**：对接 JumpServer `db_client` 协议接口，安全获取 Redis 终端连接凭据。
- **UI 资产树直连入口**：在 VS Code 侧边栏 JumpServer 资产树中展示 Redis 资产节点，支持点击直接拉起 Redis CLI 终端会话。
- **终端交互优化**：基于 xterm.js 提供原生 Redis 命令行交互体验，自动处理提示符回显与终端重绘。

#### 2. Redis MCP 命令执行工具 (`jumpserver_redis_execute_command`)
- **MCP 工具全新发布**：注册并暴露 `jumpserver_redis_execute_command`，赋能 AI Agent 直接在 JumpServer Redis 终端中执行指令。
- **`ECHO` 标记精准捕获**：引入 `RedisCliExecutor`，利用注入 `ECHO` marker 输出分界机制，精确提取目标命令输出，彻底消除提示符、ANSI 颜色代码及终端回绘噪点。
- **回车换行 (`\r`) 兼容**：底层适配 `redis-cli` 交互缓冲特性，保证 marker 命令稳定触发与执行。
- **单行与非阻塞保护**：严格限制单次调用仅支持单条 Redis 指令，主动拦截多行 payload；对阻塞式命令（如 `SUBSCRIBE`、`MONITOR`、`BLPOP` 等）进行阻断并指引使用交互式终端。

#### 3. Redis 安全拦截与二次确认体系 (`RedisSafety`)
- **高危命令黑名单拦截**：启发式检测并严格阻断 `FLUSHALL`、`FLUSHDB`、`SHUTDOWN`、`CONFIG`、`DEBUG`、`SAVE`、`BGSAVE`、`BGREWRITEAOF`、`SLAVEOF`、`REPLICAOF` 等高危破坏性指令。
- **写操作状态确认**：针对 `SET`、`DEL`、`HSET`、`LPUSH` 等修改类指令，强制接入 `formatCommandConfirmMessage` 弹窗确认，明确提示目标主机与执行命令，用户确认后方可执行；只读命令（`GET`、`HGET`、`SCAN`、`PING`、`INFO` 等）安全快速放行。

#### 4. MCP 工具链统一与架构重构 (Unified Terminal MCP Toolchain)
- **终端上下文与输入工具统一**：废弃原分散的 MySQL 专用工具，统一采用通用的 `jumpserver_get_terminal_context` 与 `jumpserver_send_terminal_input`，支持通过 `connectionKind` (`ssh` / `mysql` / `redis`) 灵活检索与定向操作各协议终端。
- **技能规范更新**：更新 `skills/at-jumpserver-terminal-mcp/SKILL.md`，增加 Redis 最佳实践指导（推荐 `SCAN` 替代 `KEYS *`、限制输出为 64KB/256KB）。
- **MCP Hub 0.3.0 深度集成**：完整继承 `@at-series/mcp-hub@^0.3.0` 安全基准（禁用跨域重定向、2MB 响应流式截断、常数时间 Token 校验）。

---

## [v0.1.6] - 2026-08-14

- **MCP Hub 升级**：依赖切为公共 npm 包 `@at-series/mcp-hub@^0.3.0`，适配最新集中式 Hub 协议。
- **空闲超时断开**：支持 `jumpserverManager.idleDisconnectMinutes` 配置，超时无操作自动断开终端以释放 JumpServer 连接配额。
- **UI 响应优化**：Toast 弹窗改为非阻塞异步，解决长耗时操作下调用方卡死的问题。
- **KoKo Socket 容错**：增强 KoKo WebSocket 死亡检测，限制发送队列长度，防止网络异常导致内存泄露。
- **日志脱敏与生命周期**：新增 Output Channel 日志通道，统一两阶段凭据脱敏，修复 subscriptions 泄露。
- **资产分页与搜索**：`jumpserver_list_assets` 支持 `search`、`limit`、`offset` 分页，解决大规模资产列表截断问题。

---

## [v0.1.5] - 2026-05-28

- **SFTP 文件管理**：支持 JumpServer 远程文件树浏览、文件预览、内存草稿编辑与自动回写保存、上传、下载、删除、重命名与新建目录。
- **主机 IP 一键复制**：在资产节点增加 `Copy Host IP` 快捷菜单。
- **AT Series MCP Hub 拆分**：将多插件分散的 MCP Server 架构收敛为单一的 AT Series Hub 统一接入点。

---

## [v0.1.4] - 2026-05-27

- **MySQL 终端支持**：支持识别 JumpServer MySQL 数据库资产并建立终端连接。
- **SQL 执行 MCP 工具**：引入 `jumpserver_mysql_execute_sql` 工具，支持安全的只读/写 SQL 区分与拦截确认。

---

## [v0.1.0] ~ [v0.1.3] - 2026-05-13

- **首发版本发布**：JumpServer 账号认证、资产树（节点/组织/区域分组）、SSH 终端 Webview 连接（基于 xterm.js 与 WebSocket 双向流式通信）、VS Code `SecretStorage` 密码加密存储。
