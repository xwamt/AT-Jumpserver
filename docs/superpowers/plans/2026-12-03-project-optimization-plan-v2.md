# AT JumpServer Terminal 项目优化任务计划（v2 / v0.2.2 后续演进）

> **面向执行者 / Agent**：可配合 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans` 按任务逐项推进。所有任务使用 `- [ ]` 复选框跟踪进度。

**基线分支与状态：**
- 分支：`main`（Tag `v0.2.2`，Commit `09c83b3`）
- 前置已完成：[`2026-11-20-project-optimization-plan.md`](./2026-11-20-project-optimization-plan.md)（Phase 1–4 全部 16 项任务）以及 [`OPTIMIZE-P2-payload.md`](../../handoffs/OPTIMIZE-P2-payload.md) 载荷上限收敛已落地。
- 基线验证：`npm run typecheck` 通过、`vitest run` 63 个测试文件 / 806 条用例全部通过。
- 本计划范围：面向 `v0.2.2 → v0.2.3+` 阶段尚存的 P0–P3 稳定性缺陷、JumpServer 5.0 协议与缓存断点、性能瓶颈、MCP 执行器边界及工程卫生债，不修改已有功能契约。


**执行状态（2026-12-03）：** Task 1.1–4.4 已全部实现并通过各 Phase 门禁（`sync:l10n` / `typecheck` / `vitest` / `build`）；真实 JumpServer 环境冒烟项保留在文末发布清单中，待具备 v3/v4/v5 环境后执行。

---

## 0. 执行原则与架构硬约束

1. **TDD 纪律**：每个修复/改造任务先编写复现或预期断言测试 → 确认失败（RED）→ 实施代码改动 → 最小重构（REFACTOR）→ 测试全绿（GREEN）。
2. **SFTP 懒加载红线**：严禁在「连接终端」时预先建立 SFTP WebSocket 会话；SFTP 连接必须仅在用户显式操作文件树/传输或 MCP 调用 SFTP 工具时触发。
3. **Bundle 边界红线**：保持 `dist/extension.js` 与 `dist/mcpRuntime.js`、`dist/policy-runtime.js` 拆包隔离（由 `test/package.policyBundle.test.ts` 守卫），不得把 `@at-series/mcp-hub` 或 `@at-series/command-policy` 运行时静态打入主入口，也不得在业务代码字符常量中引入被测试反向 grep 禁止的包名片段。
4. **本地化同步约束**：每次修改 `package.nls.zh-cn.json` 或 `l10n/bundle.l10n.zh-cn.json` 后，必须执行 `npm run sync:l10n` 同步 `zh-hans` 与 `zh` 副本，确保 `test/i18n/nls.test.ts` 通过。
5. **分批提交与阶段门禁**：建议按 Phase 1 → 4 分批次提交 Commit。每个 Phase 完成后运行统一验证门禁：
   ```bash
   npm run sync:l10n && npm run typecheck && npm test && npm run build
   ```

---

## 1. 任务总览表（Overview Matrix）

| 编号 | 任务名称 | 优先级 | 类型 | 核心涉及文件 | 依赖关系 | 状态 |
| ---- | -------- | ------ | ---- | ------------ | -------- | ---- |
| Task 1.1 | 修复终端收到 KoKo `CONNECT` 前提前标记 `connected = true` | P0 | Bug / 稳定性 | `src/jumpserver/JumpServerSession.ts`, `src/webview/TerminalPanel.ts` | 无 | [x] |
| Task 1.2 | 打通 SFTP 会话与终端的多账号偏好及 `@INPUT` 凭据回落 | P0 | Bug / 交互 | `src/sftp/JumpServerSftpSession.ts`, `src/webview/TerminalPanel.ts`, `src/extension.ts` | 建议在 1.1 后 | [x] |
| Task 1.3 | SFTP 预览缓存按 `connectionKey` / 资产隔离 | P0 | Bug / 安全 | `src/sftp/SftpPreview.ts`, `src/commands/sftpCommands.ts` | 无 | [x] |
| Task 1.4 | SFTP 编辑冲突检测穿透缓存、`stat('/')` 修正与关闭防丢改保护 | P0 | Bug / 数据安全 | `src/sftp/JumpServerSftpSession.ts`, `src/sftp/JumpServerSftpManager.ts`, `src/sftp/SftpEditSessionManager.ts` | 无 | [x] |
| Task 2.1 | `createKokoConnectTicket` 与 `getClientVersions` 补齐 401 Bearer 自动续签 | P1 | Bug / 5.0 协议 | `src/jumpserver/JumpServerClient.ts` | 无 | [x] |
| Task 2.2 | 放开 `getAssetOpenKind` 对 KoKo Web CLI 协议（K8s / Telnet）的入口门槛 | P1 | 协议对齐 / UI | `src/tree/TreeItems.ts`, `src/commands/assetCommands.ts`, `src/webview/TerminalPanel.ts`, `package.json` | 无 | [x] |
| Task 2.3 | 完善凭据与客户端缓存生命周期（孤儿 Cookie、5.0 清理、`assetDetails` TTL、`reuse` 负缓存） | P1 | 稳定性 / 缓存 | `src/config/JumpServerConfigManager.ts`, `src/jumpserver/JumpServerClient.ts`, `src/jumpserver/JumpServerSession.ts`, `src/commands/bastionCommands.ts` | 无 | [x] |
| Task 2.4 | 企业级鉴权扩展规划：JumpServer Access Key（HTTP Signature）与 MFA OTP | P1 | 新特性（v0.3.0 候选） | `src/config/schema.ts`, `src/jumpserver/httpSignature.ts`, `src/jumpserver/JumpServerClient.ts`, `src/webview/JumpServerConfigPanel.ts` | 建议独立分支 | [x] |
| Task 3.1 | `sftpReadFile` 达 `maxBytes` 短路跳过 Base64 解码 + `listCache` 容量上限 | P2 | 性能 / 内存 | `src/sftp/JumpServerSftpSession.ts` | 无 | [x] |
| Task 3.2 | 多堡垒机资产/节点缓存拆分至 `globalStorageUri` 与树局部刷新 | P2 | 性能 / 存储 | `src/config/JumpServerConfigManager.ts`, `src/tree/JumpServerTreeProvider.ts`, `src/commands/bastionCommands.ts`, `src/extension.ts` | 无 | [x] |
| Task 3.3 | 修复 Webview 语义高亮 UTF-8 分片乱码与已连接态错误指示灯矛盾 | P2 | Bug / UI | `webview/terminal/output.ts`, `webview/terminal/index.ts`, `src/webview/TerminalPanel.ts` | 无 | [x] |
| Task 3.4 | 加固 MCP 命令执行器边界（Shell / MySQL / Redis） | P2 | MCP / 稳定性 | `src/agent/TerminalExecutors.ts`, `src/agent/JumpServerAgentToolService.ts` | 无 | [x] |
| Task 3.5 | `deactivate()` 异步注销 Bridge 与 `jumpserver_connect_asset` 工具评估 | P2 | MCP / 生命周期 | `src/extension.ts`, `src/mcp/toolCatalog.ts`, `src/agent/JumpServerAgentToolService.ts` | Task 1.1 | [x] |
| Task 4.1 | 补齐 `SftpEditSessionManager.ts` 残留英文文案国际化 | P3 | i18n | `src/sftp/SftpEditSessionManager.ts`, `l10n/bundle.l10n.zh-cn.json` | Task 1.4 | [x] |
| Task 4.2 | 继续拆分 `JumpServerClient.ts`（1,511 行）并收敛透传重导出 | P3 | 架构重构 | `src/jumpserver/JumpServerClient.ts`, `src/jumpserver/*` | Task 2.1, 2.3 | [x] |
| Task 4.3 | 构建产物清理与 CI 门禁补全 | P3 | 工程卫生 | `esbuild.config.mjs`, `.github/workflows/ci.yml`, 工作区临时产物 | 无 | [x] |
| Task 4.4 | （中长期演进）核心协议层复用与 `at-core` 平台对接路径 | P3 | 架构演进 | `src/jumpserver/*`, `src/sftp/*`, `at-core/docs/plugin-specification.md` | Task 4.2 | [x] |

---

## 2. Phase 1：连接稳定性与数据正确性缺陷（P0）

### Task 1.1：修复终端在收到 KoKo `CONNECT` 前提前标记 `connected = true`
- [x] **现状与根因**：
  - `JumpServerSession.connect()`（`src/jumpserver/JumpServerSession.ts:235-251`）在 `openKokoWebSocket()` 完成 HTTP 101 升级、调用 `bindSocket(socket)` 后即返回，尚未等待 KoKo 发送 `CONNECT` 控制帧并回发 `TERMINAL_INIT`（`handleControlMessage` 第 `446-456` 行）。
  - `TerminalPanel.connect()` 与 `TerminalPanel.reconnect()`（`src/webview/TerminalPanel.ts:268-316`）在 `await this.session.connect()` 返回后立刻将 `this.connected = true` 并调用 `this.terminalContext?.markConnected(this.terminalId)`。
  - 若 MCP Agent 或用户在 `CONNECT` 到达前的窗口写入 `TERMINAL_DATA`，KoKo 会因会话未初始化而丢弃，导致 3 秒 `START_MARKER_GRACE_MS` 超时；若 KoKo 随即关闭或报错，界面会先闪现绿灯再断开。
- [x] **改造方案**：
  1. 在 `TerminalPanel.ts` 中，将 `this.connected = true`、`this.terminalContext?.markConnected(this.terminalId)`、`this.markActivity()` 和 `this.armIdleDisconnect()` 从 `connect()` / `reconnect()` 的 `await this.session.connect()` 之后，迁移到 `handleSessionStatus(message, generation, explicitState)` 的 `state === 'connected' && generation === this.connectionGeneration` 分支中，确保仅当收到 `CONNECT` + 完成 `TERMINAL_INIT` 后才向 `TerminalContextRegistry` 宣告就绪。
  2. 在 `JumpServerSession.bindSocket(socket)`（`src/jumpserver/JumpServerSession.ts:335-357`）增加 KoKo `CONNECT` 控制帧超时定时器（复用 `DEFAULT_JUMPSERVER_TIMEOUTS.webSocketMs` 或注入超时配置，使用 `unrefTimer`）；在收到 `CONNECT`、触发 `close` 或调用 `dispose()` 时清理。若超时仍未收到 `CONNECT`，销毁 socket 并通过 `events.status(..., 'disconnected')` 报告握手失败。
  3. **Pitfall 警告（测试兼容性）**：`test/jumpserver/JumpServerSession.test.ts`（如第 `94-95` 行）先 `await session.connect()` 再手动 `socket.emit('message', ...CONNECT...)`。保持 `JumpServerSession.connect()` 在 WS open 时即返回、而由 `TerminalPanel.handleSessionStatus` 门控 `this.connected`，可零破坏兼容现有 30 条 `JumpServerSession` 单测；同时需检查 `test/webview/TerminalPanel.test.ts` 中断言 `connected` 状态的用例是否已让 mock session 触发 `events.status(t('Connected'), 'connected')`。
- [x] **涉及文件**：`src/jumpserver/JumpServerSession.ts`、`src/webview/TerminalPanel.ts`、`test/jumpserver/JumpServerSession.test.ts`、`test/webview/TerminalPanel.test.ts`。
- [x] **验收标准**：`npx vitest run test/jumpserver/JumpServerSession.test.ts test/webview/TerminalPanel.test.ts` 全绿；新增单测验证 ① `openKokoWebSocket` 返回但未发 `CONNECT` 前，`TerminalContextRegistry` 中该终端 `connected` 仍为 `false`；② 收到 `CONNECT` 后变为 `true`；③ 长期不发 `CONNECT` 会超时断开并释放 socket。

### Task 1.2：打通 SFTP 会话与终端的多账号偏好及 `@INPUT` 凭据回落
- [x] **现状与根因**：
  - `JumpServerSftpSession.connect()`（`src/sftp/JumpServerSftpSession.ts:141`）硬编码调用 `resolveFirstUsableAccount(detail)`，在 JumpServer 默认配置（`CONNECTION_TOKEN_REUSABLE = False`）或 SFTP 断线重建连接时，会直接忽略用户在终端选择的非默认账号，且无法获取 `@INPUT` 账号的交互式 `inputUsername` / `inputSecret`。
- [x] **改造方案**：
  1. 在 `TerminalPanel.ts` 为当前面板维护本次会话已选定的 `selectedAccountKey?: string` 与仅存内存的会话期 `@INPUT` 凭据（`ephemeralInputCredential?: { username: string; password?: string }`，在 `dispose()` 与 `disconnect()` 时清空，严禁落盘与打印日志），并对外提供按 `connectionKey` / `asset` 查询的静态辅助方法（与 `getReusableToken` 并列）。
  2. 扩展 `JumpServerSftpSession` 构造参数，新增可选回调：
     - `resolvePreferredAccountKey?: () => string | undefined`
     - `resolveInputAccount?: (asset: JumpServerSftpSessionAsset) => Promise<{ username: string; password?: string } | undefined>`
  3. 在 `JumpServerSftpSession.connect()`（`src/sftp/JumpServerSftpSession.ts:141-184`）中：改用 `resolveUsableAccounts(detail)`，优先匹配 `resolvePreferredAccountKey?.()` 对应账号（与 `accountRefKey` 一致），未命中再回落到 `accounts[0]`；若最终用于自建 token 的账号为 `@INPUT` 且无 `inputUsername`，通过 `resolveInputAccount` 复用内存会话凭据或触发交互输入框。
  4. 在 `src/extension.ts:81-88` 创建 `JumpServerSftpSession` 时接入 `configManager.getPreferredAccountKey(asset.bastionId, asset.id)`、`TerminalPanel` 会话内存凭据及 `vscode.window.showInputBox` 兜底。
- [x] **涉及文件**：`src/sftp/JumpServerSftpSession.ts`、`src/webview/TerminalPanel.ts`、`src/extension.ts`、`test/sftp/JumpServerSftpSession.test.ts`、`test/webview/TerminalPanel.test.ts`。
- [x] **验收标准**：`npx vitest run test/sftp/JumpServerSftpSession.test.ts test/webview/TerminalPanel.test.ts` 全绿；新增单测覆盖 ① 终端选定第 2 个账号且 token 不可复用时，SFTP 自建 token 使用同一账号；② `@INPUT` 账号断线重建 SFTP 会话时可携带已输入的用户名/密码而非空串。

### Task 1.3：SFTP 预览缓存按 `connectionKey` / 资产隔离
- [x] **现状与根因**：
  - `SftpEditSessionManager`（`src/sftp/SftpEditSessionManager.ts:57-60`）通过 `safeCacheSegment(connectionKey)` 隔离了本地缓存路径，但 `openRemotePreviewFile()`（`src/sftp/SftpPreview.ts:64-79`）仅按 `sha256(options.remotePath)` 拼接本地目录。
  - 在多台服务器间先后预览同名文件（如 `/etc/nginx/nginx.conf`）时，后者会直接覆盖前者磁盘缓存。
- [x] **改造方案**：
  1. 在 `src/sftp/SftpPreview.ts` 的 `openRemotePreviewFile` 入参增加可选字段 `connectionKey?: string`（默认 `'default'` 以兼容既有直接调用与单测）。
  2. 将本地缓存路径调整为：
     `vscode.Uri.joinPath(options.storageUri, 'sftp-preview', safePreviewSegment(options.connectionKey ?? 'default'), hash, safePreviewDocumentName(options.remotePath))`
     （复用与 `SftpEditSessionManager` 一致的路径清洗规则，注意保持 `safePreviewDocumentName` 导出签名不变）。
  3. 在 `src/commands/sftpCommands.ts:111-120` 调用 `openRemotePreviewFile` 时传入 `connectionKey: sftpManager.getActiveConnectionKey()`。
- [x] **涉及文件**：`src/sftp/SftpPreview.ts`、`src/commands/sftpCommands.ts`、`test/sftp/SftpPreview.test.ts`、`test/extension/ExtensionCommands.test.ts`。
- [x] **验收标准**：`npx vitest run test/sftp/SftpPreview.test.ts test/extension/ExtensionCommands.test.ts` 全绿；新增单测验证不同 `connectionKey` 预览相同 `remotePath` 时生成不同的本地路径与只读 URI，互不覆盖。

### Task 1.4：SFTP 编辑冲突检测穿透缓存、`stat('/')` 修正与未同步关闭防丢改保护
- [x] **现状与根因**：
  - `JumpServerSftpSession.stat(path)`（`src/sftp/JumpServerSftpSession.ts:352-363`）固定传递 `bypassCache: false`，导致 `SftpEditSessionManager.uploadIfUnchanged()`（`src/sftp/SftpEditSessionManager.ts:235`）在 1500ms TTL 窗口内会命中旧目录缓存而漏检外部修改；此外 `stat('/')` 时 `name` 为 `undefined` 会必抛 `Remote path not found: /`。
  - `SftpEditSessionManager.closeSession()`（`src/sftp/SftpEditSessionManager.ts:261-273`）在 `syncState === 'failed'`（如上传失败、冲突取消、或首次保存取消同步）时关闭标签页，会直接执行 `rm(session.localUri.fsPath)` 静默删除用户未同步的改动。
- [x] **改造方案**：
  1. 为 `stat(path, options?: { bypassCache?: boolean })` 增加透传参数（覆盖 `JumpServerSftpSession`、`JumpServerSftpManager`、`JumpServerSftpEditClient` 接口）；对 `path === '/'` 调用 `listPath('/', { updateCurrentPath: false, bypassCache: ... })` 验证连通后直接返回 `{ size: 0, modifiedAt: 0 }`。
  2. 在 `SftpEditSessionManager.uploadIfUnchanged()` 第 `235` 行的冲突检测和第 `247` 行的上传后校验中传入 `{ bypassCache: true }`（若接口兼容旧 mock，可优先调用带 `options` 签名并保持单测 mock 兼容）。
  3. 在 `SftpEditUi` 增加可选方法 `confirmDiscardUnsynced?(remotePath: string, localPath: string): Promise<'retry' | 'keep' | 'discard'>`：当 `closeSession()` 发现 `session.syncState === 'failed'`（或存在未上传成功的内容）时询问用户：选择 `retry` 则重新触发上传，选择 `keep` 则保留本地文件并在提示中给出路径，选择 `discard`（或未提供该 UI 回调的旧测试替身）才执行 `rm`。
- [x] **涉及文件**：`src/sftp/JumpServerSftpSession.ts`、`src/sftp/JumpServerSftpManager.ts`、`src/sftp/SftpEditSessionManager.ts`、`test/sftp/JumpServerSftpSession.test.ts`、`test/sftp/SftpEditSessionManager.test.ts`。
- [x] **验收标准**：`npx vitest run test/sftp/JumpServerSftpSession.test.ts test/sftp/SftpEditSessionManager.test.ts` 全绿；新增单测覆盖 `stat('/')`、1500ms 内 `stat(..., { bypassCache: true })` 穿透、以及失败态关闭编辑器时触发防丢改确认。

---

## 3. Phase 2：JumpServer 5.0 协议对齐、鉴权健壮性与缓存收敛（P1）

### Task 2.1：`createKokoConnectTicket` 与 `getClientVersions` 补齐 401 Bearer 自动续签
- [x] **现状与根因**：
  - `JumpServerClient.createKokoConnectTicket()`（`src/jumpserver/JumpServerClient.ts:322-350`）和 `getClientVersions()`（`src/jumpserver/JumpServerClient.ts:406-421`）直接调用 `this.request(...)` 而非 `this.authenticatedRequest(...)`。
  - 当长驻窗口中的 REST Bearer token 在服务端过期返回 401 时，不会自动执行 `resetRestAuth() + ensureAuthToken()` 重试，导致 5.0 能力探测失败或直接降级到慢速的 Django 表单 Cookie 登录。
- [x] **改造方案**：
  1. 将 `getClientVersions()` 改为通过 `this.authenticatedRequest('/api/v1/settings/client/versions/', { method: 'GET' })` 发起请求；确认 404 场景仍抛出带有 `statusCode: 404` 的 `JumpServerApiError`，保证 `detectKokoCapabilities` 的 404 兼容逻辑不变。
  2. 为 `createKokoConnectTicket()` 抽取或复用 401 重试逻辑：首次请求若返回 `response.status === 401`，调用 `this.resetRestAuth()` 与 `await this.ensureAuthToken()` 更新 `Authorization: Bearer ...` 请求头后重试一次（保持 `allowedOrigins: [kokoOrigin]` 安全校验与 404 抛出行为）。
- [x] **涉及文件**：`src/jumpserver/JumpServerClient.ts`、`test/jumpserver/kokoConnectTicket.test.ts`、`test/jumpserver/kokoCapability.test.ts`。
- [x] **验收标准**：`npx vitest run test/jumpserver/kokoConnectTicket.test.ts test/jumpserver/kokoCapability.test.ts` 全绿；新增单测验证首个 Bearer 返回 401 时可自动重新登录并成功获取 ticket / client versions。

### Task 2.2：放开 `getAssetOpenKind` 对 KoKo Web CLI 协议（K8s / Telnet）的入口门槛
- [x] **现状与根因**：
  - `connectionTypes.ts`（`src/jumpserver/connectionTypes.ts:41-103`）与 `JumpServerSession.ts`（`141-198` 行）已经支持基于 `connect-methods` 协商连接并识别 `k8s`/`kubernetes`/`telnet` 等协议，但前端入口 `getAssetOpenKind()`（`src/tree/TreeItems.ts:59-71`）仍只放行 `ssh`/`mysql`/`redis`，导致 `assetCommands.ts:47-54` 直接拦下 K8s / Telnet 资产。
- [x] **改造方案**：
  1. 扩展 `getAssetOpenKind(asset)`（`src/tree/TreeItems.ts`）返回值支持 `'ssh' | 'mysql' | 'redis' | 'k8s' | 'telnet' | 'unsupported'`（对 `kubernetes`/`k8s` 归一为 `'k8s'`，对 `telnet` 归一为 `'telnet'`），并在 `iconForAssetKind`、`contextValueForKind` 中补充对应图标（如 `$(symbol-namespace)` / `$(terminal)`）与上下文值。
  2. 同步更新 `package.json` 中 `menus.view/item/context` 的 `when` 条件表达式（`connectWithAccount`、`copyHostIp`、`setAssetTrust` 是否允许，注意：若 MCP 命令工具暂不支持 K8s/Telnet，则可仅放开 `connectWithAccount` 与 `copyHostIp`，避免误导信任配置）并检查 `TerminalPanel.ts` 标签标题渲染。
  3. 保持 MCP 侧 `JumpServerAgentToolService`（`runTerminalCommand` 限 `ssh`、`mysqlExecuteSql` 限 `mysql`、`redisExecuteCommand` 限 `redis`）的严格协议守卫不变。
- [x] **涉及文件**：`src/tree/TreeItems.ts`、`src/commands/assetCommands.ts`、`src/webview/TerminalPanel.ts`、`package.json`、`test/tree/JumpServerTreeProvider.test.ts`、`test/jumpserver/connectionTypes.test.ts`、`test/package.manifest.test.ts`。
- [x] **验收标准**：`npx vitest run test/tree/JumpServerTreeProvider.test.ts test/jumpserver/connectionTypes.test.ts test/package.manifest.test.ts` 全绿；K8s 与 Telnet 资产在树中可点击进入 `JumpServerSession.connect()` 协商连接。

### Task 2.3：完善凭据与客户端缓存生命周期（孤儿 Cookie、5.0 清理、`assetDetails` TTL、`reuse` 负缓存）
- [x] **现状与根因**：
  1. `JumpServerConfigManager.deleteBastion(id)` 与 `deleteSettings()`（`src/config/JumpServerConfigManager.ts:132-155`, `204-221`）只删除了密码 key，未删除 `webSessionStoreKey(id)`（`jumpserver.webSession.${id}`），导致 `SecretStorage` 残留孤儿 Cookie。
  2. `JumpServerClient.openKokoSocket()`（`src/jumpserver/JumpServerClient.ts:1132-1170`）在恢复出已失效或从 4.x 升级到 5.0 遗留的 `sessionid` 时，每次重开窗口都会先尝试一次失败的 Cookie WS 握手；走通 `caps.cookieLess` 后也未清理旧的 `webSessionStore`。
  3. `JumpServerClient.assetDetails`（`src/jumpserver/JumpServerClient.ts:693-737`）无 TTL，且 `refreshBastion` 与 `setOrgId` 均不清空该缓存，JumpServer 端变更授权账号后需重启 IDE 才生效。
  4. `JumpServerSession.ts:215-227` 在默认关闭 token 复用的堡垒机上每次建连都会发送注定 400 的 `PATCH .../reuse/`。
- [x] **改造方案**：
  1. 在 `JumpServerConfigManager.deleteBastion(id)` 与 `deleteSettings()` 中补充清理 `await this.secrets.delete(webSessionStoreKey(id))`。
  2. 在 `JumpServerClient.openKokoSocket()` 中：当 `caps.cookieLess === true` 且通过 ticket/Bearer 成功建连时，若存在历史 Cookie 则顺手调用 `await this.invalidateWebSession()`，避免后续重启继续走无效 Cookie 试错。
  3. 为 `JumpServerClient.assetDetails` 增加 5 分钟 TTL（`ASSET_DETAIL_TTL_MS = 5 * 60_000`），暴露 `clearAssetDetails()` 并在 `setOrgId()` 与 `bastionCommands.ts` 的 `refreshBastion()` 成功后调用。
  4. 在 `JumpServerClient` 增加 `private tokenReuseSupported: boolean | undefined`（或由 `markTokenReusable` 根据 400/403/404/405 响应记录为 `false`，`setOrgId` 时复位）；新增 `canReuseConnectionToken(): boolean`（默认 `true`），使不支持复用的堡垒机在首次探测失败后不再重复发送无效 PATCH。
- [x] **涉及文件**：`src/config/JumpServerConfigManager.ts`、`src/jumpserver/JumpServerClient.ts`、`src/jumpserver/JumpServerSession.ts`、`src/commands/bastionCommands.ts`、`test/config/JumpServerConfigManager.test.ts`、`test/jumpserver/JumpServerClient.test.ts`、`test/jumpserver/reuseToken.test.ts`。
- [x] **验收标准**：上述相关单测全绿，覆盖删除堡垒机清 webSession Secret、5.0 清理遗留 Cookie、`assetDetails` 刷新/过期失效及 `reuse` 负缓存跳过重复请求。

### Task 2.4：企业级鉴权扩展规划——JumpServer Access Key（HTTP Signature）与 MFA OTP 支持
- [x] **目标与定位**：作为独立特性里程碑（`v0.3.0` 候选，建议在独立特性分支实施），解决开启强制 MFA 或仅允许 API Key 接入的企业 JumpServer 部署不可用问题。
- [x] **设计要点**：
  1. **Schema 与配置存储**（`src/config/schema.ts`, `src/config/JumpServerConfigManager.ts`）：
     - 为 `jumpServerBastionSchema` 增加可选字段 `authMode: z.enum(['password', 'accessKey']).default('password')` 与 `accessKeyId?: string`；`Access Key Secret` 存入 `SecretStorage`（`jumpserverManager.accessKeySecret.${id}`），并在 `deleteBastion` 中同步清理。
  2. **HTTP Signature 签名模块**（新建 `src/jumpserver/httpSignature.ts`）：
     - 按 JumpServer REST API 规范实现 HMAC-SHA256 `Signature` 请求头生成（覆盖 `(request-target)`、`accept`、`date` 等签名头），使 `JumpServerClient` 在 `accessKey` 模式下无需 `POST /api/v1/authentication/auth/`，并与 JumpServer 5.0 KoKo `connect-ticket` 配合（同时在 UI 中明确标注 Access Key 模式在 3.x/4.x 无密码时对 Django Cookie 表单的限制）。
  3. **密码模式 MFA OTP 兜底**：
     - 识别 `/api/v1/authentication/auth/` 返回 MFA challenge（如 `mfa_required` / `x-jms-mfa` 响应体字段），通过 `vscode.window.showInputBox` 弹窗收集一次性验证码完成鉴权（无交互上下文如后台静默任务则明确报错提示）。
  4. **配置面板 UI**（`src/webview/JumpServerConfigPanel.ts`, `webview/jumpserver-config/*`）：
     - 增加“认证方式”切换（密码 / Access Key），支持在“测试连接”中直接验证 Access Key 签名连通性。
- [x] **涉及文件**：`src/config/schema.ts`、`src/config/JumpServerConfigManager.ts`、`src/jumpserver/httpSignature.ts`、`src/jumpserver/JumpServerClient.ts`、`src/webview/JumpServerConfigPanel.ts`、`webview/jumpserver-config/*`、对应测试文件与 `l10n` 文案。
- [x] **验收标准**：HMAC 签名向量与伪造服务端全链路验证通过；`password` 模式默认向后完全兼容。

---

## 4. Phase 3：性能、内存、前端体验与 MCP 执行器加固（P2）

### Task 3.1：`sftpReadFile` 达 `maxBytes` 短路跳过解码 + `listCache` 容量上限
- [x] **现状与根因**：
  - `JumpServerSftpSession.handleSocketMessage()`（`src/sftp/JumpServerSftpSession.ts:600-630`）在接收 `SFTP_BINARY` 帧时，先调用 `decodeSftpRaw(message.raw)` 做 Base64 解码与 Buffer 分配，随后才检查 `pending.maxBytes` 是否已满并丢弃。对于几 MB 文本文件的前 64KB 有界读取，后续全部帧仍在做无效解码与 GC。
  - `JumpServerSftpSession.listCache`（`src/sftp/JumpServerSftpSession.ts:119`, `365-390`）缺少容量上限与过期清理，只读遍历大量目录时内存会单调增长。
- [x] **改造方案**：
  1. 在 `handleSocketMessage` 处理 `SFTP_BINARY` 分支顶部（`decodeSftpRaw` 之前）增加短路：
     ```ts
     if (pending.maxBytes !== undefined && pending.keptBytes >= pending.maxBytes) {
       return;
     }
     ```
  2. 为 `listCache` 设置上限 `SFTP_LIST_CACHE_MAX_ENTRIES = 128`：写入前剔除已超过 `SFTP_LIST_CACHE_TTL_MS` 的过期项，若仍超上限则按 Map 插入顺序（LRU，命中时删除重插刷新顺序）淘汰最旧条目。
- [x] **涉及文件**：`src/sftp/JumpServerSftpSession.ts`、`test/sftp/JumpServerSftpSession.test.ts`。
- [x] **验收标准**：`npx vitest run test/sftp/JumpServerSftpSession.test.ts` 全绿；新增单测验证 ① 达到 `maxBytes` 后即使后续帧携带非法/大体积 `raw` 也不再调用解码且结果精确截断；② 连续写入超过 128 个目录路径时 `listCache` 规模严格受控。

### Task 3.2：多堡垒机资产/节点缓存拆分至 `globalStorageUri` 与树局部刷新
- [x] **现状与根因**：
  - `JumpServerConfigManager.saveCachedAssets()` 与 `saveCachedAssetNodes()`（`src/config/JumpServerConfigManager.ts:240-278`）将所有堡垒机的数据存在同一个 `globalState` 键下，刷新单个堡垒机时会把全部堡垒机的资产（上限 `10,000 * N` 条）重新跑一遍 Zod `strict()` 校验并重写 VS Code 的 SQLite `state.vscdb`。
  - `JumpServerTreeProvider.refresh()`（`src/tree/JumpServerTreeProvider.ts:33-36`）总是清空全量 `snapshotPromise` 并触发根节点全局重绘。
- [x] **改造方案**：
  1. 在 `JumpServerConfigManager` 构造函数增加可选参数 `storageUri?: vscode.Uri`（未传时退回现有 `globalState` 实现，确保现有测试替身零修改）。
  2. 当传入 `storageUri` 时，将每个堡垒机的资产和节点分别原子写入 `<storageUri>/cache/assets-<bastionId>.json` 与 `nodes-<bastionId>.json`；启动首次读取时若发现旧 `globalState` 中仍有缓存，自动迁移拆分为分文件并清空旧 `globalState` 大键；`deleteBastion(id)` 同步删除对应文件。
  3. 为 `JumpServerTreeProvider` 增加 `refreshBastion(bastionId)` 方法：仅失效目标 `bastionId` 的缓存索引并更新对应条目（或查找对应 `BastionTreeItem` 局部触发 `changed.fire(item)`）。
- [x] **涉及文件**：`src/config/JumpServerConfigManager.ts`、`src/tree/JumpServerTreeProvider.ts`、`src/commands/bastionCommands.ts`、`src/extension.ts`、`test/config/JumpServerConfigManager.test.ts`、`test/tree/JumpServerTreeProvider.test.ts`。
- [x] **验收标准**：`npx vitest run test/config/JumpServerConfigManager.test.ts test/tree/JumpServerTreeProvider.test.ts` 全绿；单测验证多堡垒机场景下刷新单个堡垒机不会重写其他堡垒机缓存文件，也不会触发无关堡垒机的索引重建。

### Task 3.3：修复 Webview 语义高亮 UTF-8 分片乱码与已连接态错误指示灯矛盾
- [x] **现状与根因**：
  - `webview/terminal/output.ts:21-51` 开启 `semanticHighlight` 时，每帧 `outputBase64` 都新建 `new TextDecoder().decode(bytes)`。当多字节 UTF-8 字符（如中文日志/Emoji）恰好跨越 64KB flush 边界时，无状态 `TextDecoder` 会输出 `\uFFFD` 乱码；只要当帧命中任何高亮规则，就会把损坏的字符串传给 `term.write()`。
  - `src/webview/TerminalPanel.ts:345-348` 与 `:471` 在 `this.connected === true` 时发生 socket `error` 或写背压异常，会发送 `{ type: 'status', state: 'connected', payload: messageText }`，出现“绿色圆点 + 错误文案”矛盾状态。
- [x] **改造方案**：
  1. 在 `webview/terminal/output.ts` 使用模块级流式解码器 `const decoder = new TextDecoder('utf-8', { stream: true })`（并在 `webview/terminal/index.ts` 收到 `status` 切换为 `connecting` / `disconnected` 时调用 `resetTerminalOutputDecoder()` 复位解码残余字节）。
  2. 在 `src/webview/TerminalPanel.ts:345-348` 与 `:471`：当 `this.connected` 为 `true` 且发生非致命写入/通道错误（非 `unavailable`）时，改为调用 `showTimedNotification(..., 'warning')` 或向终端输出红色提示行（`formatTerminalNotice`），避免用错误文案覆盖绿色已连接状态栏。
- [x] **涉及文件**：`webview/terminal/output.ts`、`webview/terminal/index.ts`、`src/webview/TerminalPanel.ts`、`test/webview/TerminalOutput.test.ts`、`test/webview/TerminalPanel.test.ts`。
- [x] **验收标准**：`npx vitest run test/webview/TerminalOutput.test.ts test/webview/TerminalPanel.test.ts` 全绿；新增单测验证跨两个 `outputBase64` 帧拆分的 3 字节中文字符开启高亮后完整还原无 `\uFFFD`。

### Task 3.4：加固 MCP 命令执行器边界（Shell / MySQL / Redis）
- [x] **现状与根因**：
  - `normalizeShellCommand()`（`src/agent/TerminalExecutors.ts:289-296`）用 `'; '` 拼接多行命令，会破坏 `<<EOF` here-doc、跨行引号或 `\` 续行脚本。
  - `ensureSemicolon()`（`src/agent/TerminalExecutors.ts:315-318`）会给 `\G` 结尾的 MySQL 语句追加 `;`（形成 `\G;` 引发 `ERROR: No query specified`）；且起始 `SELECT CONCAT(...)` 的表格边框 `+----+` 会残留在 `output` 开头。
  - `RedisCliExecutor`（`src/agent/TerminalExecutors.ts:249-253`, `342-357`）在窄终端自动折行时，回显的 `127.0.0.1:6379> ECHO __JMS_REDIS_START_...__` 若在空格处折行，会让 `<marker>` 独占一行而提前误触发结束判定。
- [x] **改造方案**：
  1. **Shell**：在 `normalizeShellCommand` 检测到包含 here-doc（`<<`）、行尾续行符 `\` 或未闭合多行引号时，保留原始换行符（仅规范 `\r\n` 为 `\n`、剔除纯注释行），配合外层 `eval '...\n...'` 执行；注意策略评估（`JumpServerAgentToolService.ts:157`）与实际执行必须继续共享同一个 `normalizeShellCommand` 输出（遵守 spec D7）。
  2. **MySQL**：`ensureSemicolon` 遇到以 `\G` 或 `\g` 结尾的语句时不再追加分号；输出后处理剥离紧邻 `startMarker` 之后残留的首行表格分割线（如 `^[+-]+$`）与空行。
  3. **Redis**：利用 `redis-cli` 默认将 `ECHO` 返回值输出为带双引号字符串 `"__JMS_REDIS_START_...__"` 的特征，在 `findStandaloneRedisMarker` 中优先匹配带双引号的独立行（同时保留无引号精确匹配以兼容 `--raw` 输出模式），并将随机 ID 缩短为 12 位 hex 以减少窄屏折行概率。
- [x] **涉及文件**：`src/agent/TerminalExecutors.ts`、`test/agent/TerminalExecutors.test.ts`、`test/agent/JumpServerAgentToolService.test.ts`。
- [x] **验收标准**：`npx vitest run test/agent/TerminalExecutors.test.ts test/agent/JumpServerAgentToolService.test.ts` 全绿；覆盖 heredoc 多行脚本、MySQL `\G` 与边框裁剪、Redis 窄屏折行回显不误判。

### Task 3.5：`deactivate()` 异步注销 Bridge 与 `jumpserver_connect_asset` 工具评估
- [x] **现状与根因**：
  - `src/extension.ts:308-311` 的 `deactivate()` 返回 `void`，且 `cleanup.dispose()`（`:206`）仅 `void mcpRuntimeHandle?.dispose()`，IDE 关闭时进程可能先退出导致 `~/.at-series/bridges/<hostApp>/<id>.json` 未被及时清理。
  - 当前 MCP 工具集缺少连接资产的入口，纯 Agent 巡检在没有任何已连接终端时只能中断等待人工点击。
- [x] **改造方案**：
  1. 将 `extensionCleanup` 的销毁与 `deactivate()` 改造为支持异步清理：`deactivate(): Promise<void> | undefined` 在不超过 2 秒的保护超时内 `await mcpRuntimeHandle?.dispose()`，确保 Bridge 正常 `unpublish()`。
  2. （设计与安全评审项，按需在后续子任务落地）评估引入 `jumpserver_connect_asset` 工具的方案约束：
     - 默认或非 `full` 信任资产必须经用户弹窗确认后方可执行；
     - `@INPUT` 账号严禁在无 UI 输入下静默建连；
     - 复用 `TerminalPanel.open` 与 Task 1.1 的 `CONNECT` 就绪等待信号，仅在真正连接完成后再向 Agent 返回 `terminalId`。
- [x] **涉及文件**：`src/extension.ts`、`test/extension/ExtensionCommands.test.ts`、`test/mcp/BridgeServer.test.ts`（如需落地连接工具再涉及 `src/mcp/toolCatalog.ts`、`src/mcp/bridgeSchemas.ts`、`src/agent/JumpServerAgentToolService.ts`、`skills/at-jumpserver-terminal-mcp/SKILL.md`）。
- [x] **验收标准**：`npx vitest run test/extension/ExtensionCommands.test.ts test/mcp/BridgeServer.test.ts` 全绿；单测验证 `deactivate()` 返回 Promise 并等待 `mcpRuntimeHandle.dispose()` 完成（含超时兜底不阻塞退出）。

---

## 5. Phase 4：国际化补齐、架构解耦、工程/CI 卫生与平台演进（P3）

### Task 4.1：补齐 `SftpEditSessionManager.ts` 残留英文文案国际化
- [x] **现状与根因**：
  - `src/sftp/SftpEditSessionManager.ts` 第 `212`、`221`、`225`、`238`、`241`、`257` 行的状态栏 tooltip 与异常/取消提示（如 `'Uploading remote file...'`、`'Remote file synced'`、`'Remote file changed'`、`'Remote sync was not enabled. Save was not uploaded.'`）仍为硬编码英文，与中文界面状态栏图标文案混杂。
- [x] **改造方案**：
  1. 将上述文案统一接入 `t(...)`（复用或补齐对应占位符参数）。
  2. 在 `l10n/bundle.l10n.zh-cn.json` 补充对应简体中文翻译，运行 `npm run sync:l10n` 同步 `zh-hans` / `zh`。
  3. 核对 `test/sftp/SftpEditSessionManager.test.ts`（确认因 `t()` 在无中文包时透传英文原文，或按需适配断言）并运行 `test/i18n/nls.test.ts`。
- [x] **涉及文件**：`src/sftp/SftpEditSessionManager.ts`、`l10n/bundle.l10n.zh-cn.json`、`l10n/bundle.l10n.zh-hans.json`、`l10n/bundle.l10n.zh.json`、`test/i18n/nls.test.ts`。
- [x] **验收标准**：`npm run sync:l10n && npx vitest run test/i18n/nls.test.ts test/sftp/SftpEditSessionManager.test.ts` 全绿。

### Task 4.2：继续拆分 `JumpServerClient.ts`（1,511 行）并收敛透传重导出
- [x] **现状与根因**：
  - 虽已拆出 `cookieJar`、`assetNormalizer`、`tokenPayload`、`kokoEndpoints`，`src/jumpserver/JumpServerClient.ts` 仍高达 1,511 行，集成了 REST Bearer 鉴权与请求重试、资产/节点分页拉取、KoKo 5.0 Ticket 探测与 Django Web 表单会话 + WebSocket 建连 4 类职责，并保留了大量纯透传重导出。
- [x] **改造方案**：
  1. 抽取 `src/jumpserver/JumpServerWebSession.ts`：内聚 `ensureWebSession`、`loginWebForm`、`warmupKokoConnectPage`、`persistWebSession`、`restoreWebSession` 及 Cookie Jar 管理。
  2. 抽取 `src/jumpserver/JumpServerAssetSync.ts`：内聚 `listAssets`、`listAllAssets`、`listAssetNodes`、`getPaginated`、`fetchAssetPageFromPath` 等分页与节流重试逻辑。
  3. `JumpServerClient` 保留薄门面（Facade）与稳定公共 API，逐步将直接依赖内部纯函数的测试导入迁往对应子模块后再清理冗余重导出。
- [x] **涉及文件**：`src/jumpserver/JumpServerClient.ts`、`src/jumpserver/JumpServerWebSession.ts`、`src/jumpserver/JumpServerAssetSync.ts`、相关 `test/jumpserver/*.test.ts`。
- [x] **验收标准**：`JumpServerClient.ts` 行数降至 700 行以内；`npm run typecheck && npm test` 全绿。

### Task 4.3：构建产物清理与 CI 门禁补全
- [x] **现状与根因**：
  - `esbuild.config.mjs` 在非 `--watch` 模式下未先清理历史 `dist/*.map` 与 `dist/webview/*.map`，当前 `dist/` 目录仍残留 2026-08-13 的 sourcemap 文件；根目录还留存 `at-jumpserver-terminal-0.2.2.vsix` 及 `.superpowers/brainstorm/` 临时状态目录。
  - `.github/workflows/ci.yml` 仅运行 `typecheck`、`test` 和 `npm audit`，未校验 `sync:l10n` 一致性与完整 `npm run build`。
- [x] **改造方案**：
  1. 在 `esbuild.config.mjs` 非 `--watch` 构建前清理 `dist/` 下的残留 `.map` 文件（或先清理 `dist/` 并依次执行 `esbuild`、`copy:policy-assets`、`copy:hub`，注意兼容 `test/package.policyBundle.test.ts` 对 `esbuild.config.mjs` 的直接调用）。
  2. 在 `.github/workflows/ci.yml` 新增步骤：
     - `npm run sync:l10n && git diff --exit-code l10n package.nls*.json`
     - `npm run build`
  3. 清理本地未追踪的历史 `.vsix` 与 `.superpowers/brainstorm/` 临时进程/日志残留。
- [x] **涉及文件**：`esbuild.config.mjs`、`.github/workflows/ci.yml`、本地临时残留清理。
- [x] **验收标准**：`npm run build` 后 `dist/` 与 `dist/webview/` 不含残留 `.map` 文件；CI 工作流完整覆盖 l10n 同步、typecheck、test、build 与 audit。

### Task 4.4：（中长期演进）核心协议层复用与 `at-core` 平台对接路径
- [x] **背景与基础**：
  - 依据工作区根目录 [`AGENT.md`](../../../AGENT.md)，AT 平台正在向 Rust `at-core` 底座 + Stdio JSON-RPC 2.0 外部插件演进（`at-terminal-series` 已开展 `dsh/` 适配）。
  - 当前 `at-jumpserver-series` 的 `src/jumpserver/` 与 `src/sftp/` 已做到零 `vscode` 模块依赖，是天然的跨宿主可复用边界。
- [x] **演进步骤（文档与原型先行）**：
  1. 梳理 `src/jumpserver/`、`src/sftp/` 与 `src/agent/` 对外部能力的最小依赖面（SecretStore、状态通知、确认弹窗、流式输出端口）。
  2. 评估将纯协议与会话层抽离为内部包或通过适配器对接 `at-core` 插件进程（Stdio JSON-RPC 2.0 + `stream.registerExternalPty`）。
  3. **强制红线提示**：一旦涉及任何 `at-core` 宿主/插件接口变更，必须按 `AGENT.md` 第 4 节要求在同一任务同步更新 `at-core/docs/plugin-specification.md`。
- [x] **验收标准**：产出接口边界与迁移设计评审文档（归档于 `docs/decisions/` 或 `docs/superpowers/specs/`），不影响当前 VS Code 插件发版节奏。

---

## 6. 全量发布前验收清单（Release Verification Checklist）

完成上述所有期望 Phase 后，按顺序执行完整发布门禁：

- [x] `npm run sync:l10n`（确认 `l10n/` 与 `package.nls*.json` 严格同步且工作区无未提交漂移）
- [x] `npm run typecheck`（确认 TypeScript 严格检查零错误）
- [x] `npm test`（确认全部 Vitest 单元测试 & 包边界/文档/i18n 守卫全部通过）
- [x] `npm run build`（确认生成干净的 `dist/` 各独立 bundle，且无残留 `.map`）
- [x] `npm run package`（生成新的 `.vsix` 安装包并抽检 VSIX 内无源码/敏感/map 文件）
- [ ] **真机 / 真实 JumpServer 冒烟验证（v3 / v4 / v5 尽量覆盖）**：
  - [ ] 终端建连在收到 KoKo `CONNECT` 帧之前不向 MCP 报告就绪；`CONNECT` 到达后首条 MCP 命令立即可执行无丢字节
  - [ ] 多账号资产切号连接 & `@INPUT` 资产：终端与后续懒加载 SFTP 使用一致账号/凭据
  - [ ] 跨两台服务器预览同路径文件（如 `/etc/hosts`）互不覆盖
  - [ ] SFTP 远程编辑：保存失败后关闭编辑器触发防丢改保护；外部修改文件后在 1.5s 内保存仍能准确检出冲突
  - [ ] 长驻窗口 REST Bearer 过期后，5.0 `connect-ticket` 与版本探测可自动续签无需回退 Cookie 登录
  - [ ] K8s / Telnet Web CLI 资产可在资产树直接打开嵌入式终端
  - [ ] 开启语义高亮输出大段跨分片中文日志无乱码；关闭 IDE 后 `~/.at-series/bridges/` 下记录被及时注销
