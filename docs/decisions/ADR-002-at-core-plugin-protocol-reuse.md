# ADR-002: 核心协议层复用与 at-core 平台对接路径

## 状态

Proposed（设计评审稿，不改变当前 VS Code 插件发版节奏）

## 日期

2026-12-03

## 背景

AT 平台正在向 Rust `at-core` 底座 + Stdio JSON-RPC 2.0 外部插件架构演进（见工作区 `AGENT.md` 第 4 节）。本仓库 `at-jumpserver-series` 的 `src/jumpserver/` 与 `src/sftp/` 已经做到不依赖 `vscode` 模块，是天然的跨宿主复用边界：

- `src/jumpserver/JumpServerRestClient.ts`：REST Bearer / Access Key HTTP Signature / MFA / 超时与 Cookie Jar。
- `src/jumpserver/JumpServerWebSession.ts`：Django 表单登录、KoKo connect 页预热、Web 会话 Cookie 持久化。
- `src/jumpserver/JumpServerAssetSync.ts`：资产与节点分页、限流重试、树路径归一化。
- `src/jumpserver/JumpServerKokoTickets.ts`：KoKo 5.0 connect-ticket 获取与短期缓存。
- `src/sftp/JumpServerSftpSession.ts`：KoKo SFTP WebSocket 协议、分块上传/流式下载与会话心跳。
- `src/agent/`：MCP 命令执行器与输出收集（`TerminalOutputBuffer` 等），依赖注入的 `TerminalExecutionTarget` 只是结构接口。

本 ADR 的任务是梳理这些模块对宿主的最小依赖面，评估以“内部包”或“Stdio JSON-RPC 2.0 插件进程”形式接入 `at-core` 的路径，避免在协议层重复实现。

## 依赖面盘点

| 能力 | 当前实现 | 宿主依赖 | at-core 对应能力 |
| --- | --- | --- | --- |
| 密钥读写 | `SecretStore` / `JumpServerWebSessionStore` 结构接口 | 由扩展注入 `context.secrets` | `secret.get` / `secret.set` / `secret.delete`（AesSecretVault） |
| 状态通知 | `showTimedNotification`、`log` | `vscode.window` / OutputChannel | `window.notify` / 日志通知桥 |
| 确认弹窗 | `confirmWithTimeout` | `vscode.window.showWarningMessage` | `window.showModal` + `window.resolveInteraction` |
| 交互输入 | `vscode.window.showInputBox`（账号、`@INPUT`、MFA） | VS Code UI | `window.showInput` 或插件自定义 Webview |
| 终端输出流 | `TerminalPanel` 的 `webview.postMessage` + xterm.js | VS Code Webview | `/stream/pty/:sessionId` 二进制流 / `stream.registerExternalPty` |
| 文件编辑/预览 | `SftpEditSessionManager` + `vscode.workspace` 文本编辑事件 | VS Code 文档模型 | `document.provideContent` / Monaco 虚拟文档与 Diff |
| 资产树 | `JumpServerTreeProvider`（`vscode.TreeDataProvider`） | VS Code TreeView | `tree.getChildren` / `tree.notifyChanged` |
| MCP 工具 | `@at-series/mcp-hub` Bridge + `JumpServerAgentToolService` | IDE MCP 客户端 | `at-core` MCP Hub / UDS MCP Bridge |

结论：协议层（`src/jumpserver/*`、`src/sftp/*`）只依赖结构化的 SecretStore、状态通知、输入回调与流式输出端口。这些都可以用 at-core 的 JSON-RPC 方法表达，不需要协议层理解 VS Code 对象模型。

## 决策选项

### 方案 A：内部 npm 包 + VS Code / at-core 双适配器（推荐）

将 `src/jumpserver/*` 与 `src/sftp/*` 抽为工作区内包（例如 `@at-series/jumpserver-protocol`），由宿主侧提供适配器：

- VS Code 适配器：现有 `TerminalPanel`、`JumpServerConfigPanel`、`SftpEditSessionManager`。
- at-core 适配器：实现 `SecretStore`（转发 `secret.*` RPC）、`TerminalSink`（转发 `stream.registerExternalPty`）、`InteractionHost`（转发 `window.showModal` / `window.showInput`）。

优点：协议逻辑只有一份；VS Code 与 at-core 可并行发版；包内可用纯 Node 单测锁定协议行为。缺点：需要维护一个内部包的版本与发布流程。

### 方案 B：整体作为 at-core 外部插件进程

把整个插件作为 Stdio JSON-RPC 2.0 子进程接入 `at-core`，通过 `stream.registerExternalPty` 注册终端流，通过 `tree.getChildren` / `command.execute` 暴露资产树与命令。

优点：不改现有扩展主流程，可先做兼容层；缺点：插件进程仍需自行实现 REST/SFTP 协议，且 VS Code 与 at-core 双运行会带来凭据与缓存两份状态，需要明确单例与选举机制。

### 方案 C：直接重写为 Rust at-core 模块

长期性能最佳，但等于把已经验证过的 JumpServer 5.0 协议、KoKo ticket、SFTP 分块传输全部重写一遍，风险和成本最高，不建议作为第一步。

## 建议路径

1. **先做边界固化**（不改行为）：把 `JumpServerRestClient`、`JumpServerWebSession`、`JumpServerAssetSync`、`JumpServerKokoTickets` 作为“无 vscode 依赖”的协议层稳定下来，用现有单测作为契约。`src/jumpserver/httpSignature.ts` 与 `src/sftp/SftpProtocol.ts` 属于纯函数，可直接复用。
2. **抽取适配接口**：定义 `ProtocolHost`：
   ```ts
   interface ProtocolHost {
     secret: SecretStore;
     notify(kind: 'info' | 'warning' | 'error', message: string): void;
     confirm(message: string, actions: string[]): Promise<string | undefined>;
     input(options: { prompt: string; password?: boolean }): Promise<string | undefined>;
     openTerminal(session: ExternalPtySession): Promise<void>;
   }
   ```
   VS Code 适配器先落地，验证现有测试全绿；at-core 适配器随后实现。
3. **at-core 对接原型**：以 Stdio JSON-RPC 2.0 插件进程方式接入，只暴露最小方法集（`tree.getChildren`、`command.execute`、`secret.*`、`stream.registerExternalPty`）。先在 `mock-atp-plugin` 或独立实验分支验证，不进入主线发版。
4. **文档同步**：一旦涉及 `at-core` 宿主/插件接口字段变化，必须按 `AGENT.md` 第 4 节在同一任务内更新 `at-core/docs/plugin-specification.md`。本 ADR 只描述复用路径，不修改任何接口，因此不触发该同步义务。

## 风险与缓解

- **凭据双份**：VS Code 与 at-core 同时运行时，SecretStorage 与 at-core AesSecretVault 可能各存一份。缓解：同一时刻只允许一个宿主持有活动连接；迁移时提供一次性导入导出。
- **终端流背压**：现有 `TerminalPanel` 的 8ms/64KB 合帧逻辑不能直接搬到外部 PTY。缓解：协议层只输出 `Buffer`，合帧留在宿主适配器；at-core 侧用 `/stream/pty` 二进制帧。
- **会话单例**：KoKo WebSocket 心跳、SFTP 会话缓存都是单连接状态。缓解：插件进程按 `(host, bastionId, assetId)` 建立单例注册表，跨宿主通过 UDS 或 at-core 的 supervisor 转发。
- **版本漂移**：JumpServer 3.x/4.x/5.x 协议差异已在 `kokoCapability` 与 `JumpServerWebSession` 中分流，抽包后必须继续以 bastion 为维度缓存能力探测结果。

## 验收与交付物

- 本文档归档于 `docs/decisions/`。
- 后续实现任务需产出：`ProtocolHost` 接口定义、VS Code 适配器回归报告、at-core 原型演示（不进入 `main` 发版）。
- 当前仓库发版节奏（v0.2.x）不受影响；不修改 `at-core/docs/plugin-specification.md`。
