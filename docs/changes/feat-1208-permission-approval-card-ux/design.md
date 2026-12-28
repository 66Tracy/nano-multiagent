# feat-1208: 权限审批卡自然语言呈现、完整终态闭环与标准 ACP 兼容 — 技术方案

> 对齐: [spec.md](spec.md)

## Changelog

## 现状分析

### 涉及范围

- **共享契约与展示抽象**：`packages/product-contracts/src/chat.ts`、`packages/product-contracts/src/chat-codec.ts`、`packages/product-contracts/src/runtime-notification.ts`、`packages/product-contracts/src/permission-presentation.ts`（新建）、`packages/product-contracts/package.json`、`src/IM/shared/permission-presentation-vectors.json`（新建跨端回归向量）。
- **外部 CLI & 标准 ACP 运行时**：`packages/cli-runtime/src/drivers/acp-driver.ts`（保留标准 ACP `title`/`locations`/`kind`）、`packages/cli-runtime/src/mcp/security-gate.ts`（扩展 `HostApprovalDecision` 与 `HostApprovalRequest` 可选语义字段）、`packages/cli-runtime/src/runtime/cli-main-runtime.ts`（移除 `${toolName} ${JSON.stringify(summary)}` 拼接、补齐基于 `askTimeoutSec` 的本地审批超时与工作区越界真实判定）。
- **DSH 外部 Worker 审批源头**：`packages/dsh-integration/src/index.ts`（`askWorkerOwner` 停止向 `reason` 拼接 `JSON.stringify(safeSummary)`，透传干净结构化元数据）。
- **节点审批桥接**：`packages/personal-assistant/src/worker-approvals.ts`（透传结构化审批字段并用共享 presenter 生成可读 `question`，不再原样搬运裸 JSON）、`packages/personal-assistant/src/single-thread.ts`（补齐非允许终态决定的标准化透传）。
- **IM 中心服务端**：`apps/im-server/src/worker-permission-cards.ts`（`create`/`finish` 写入可读短句预览、兼容终态与字段保存）、`apps/im-server/src/conversation-actions.ts`（提交拒绝理由写入 `decision_reason` 并保留 `reason` 兼容，避免覆盖请求侧的 `request_reason`/`reason_code`）、`apps/im-server/src/notification-projector.ts`（为 `permission.request` 输出可读 `preview_text`）、`apps/im-server/src/message-records.ts`（`withHumanApproval` 扩展识别超时/取消/不可用审批终态，不与用户拒绝混淆）。
- **Web / Desktop 共享前端与 Work 视图**：`src/IM/frontend/src/features/chat/chat-types.ts`、`src/IM/frontend/src/features/chat/components/permission-card.tsx`、`src/IM/frontend/src/features/chat/components/message-contents.tsx`、`src/IM/frontend/src/features/chat/components/tool-presentation.ts`、`src/IM/frontend/src/features/chat/components/tool-calls-panel.tsx`、`src/IM/frontend/src/features/settings/agents/agent-work-controls.tsx`、`src/IM/frontend/src/features/settings/agents/agent-work-presenters.tsx`、`src/IM/frontend/src/styles/global.css`、`src/IM/frontend/src/i18n/{zh,en}.json`。
- **iOS 原生客户端**：`src/IM/ios/NanoIM/Features/Chat/ChatModels.swift`、`src/IM/ios/NanoIM/Features/Chat/ChatPermissionPresentation.swift`（新建）、`src/IM/ios/NanoIM/Features/Chat/ChatMessageView.swift`、`src/IM/ios/Tests/`（跨端向量与卡片状态单元测试）。

### 既有约束

- **依赖边界（`AGENTS.md` & `tests/contract/test_runtime_dependency_contract.py`）**：`PA`/`Channels`/`IM` 不可 import DSH，共享抽象必须落在 `@nano/product-contracts`，严禁跨包相对路径绕过。
- **单次授权安全红线（`docs/specs/gateway/tool-approval.md`）**：外部 Worker 与标准 ACP 审批仍只允许单次 `allow_once` / `deny`，不得向用户暴露第三方引擎的 `allow_always`；过期、取消或终局拒绝后迟答不可复活原调用。
- **协议向后兼容（`packages/product-contracts/src/chat-codec.ts`、`apps/im-server/src/worker-permission-cards.ts`）**：`worker_permission_request` 仍须保留必填字符串 `question` 与 `tool_input` 对象、以及重试幂等一致性校验；新增结构化语义字段全部为可选扩展字段，不破坏已有节点或旧客户端解码。
- **历史数据无迁库约束（`spec.md`）**：不执行历史 SQLite 迁移，升级前已落库的旧独立审批消息（`messages.content` 含裸 JSON + `已超时`）须在展示层直接从 `permission_requests[0]` 解析呈现为干净终态审计卡。
- **桌面原生通知复用边界**：`apps/desktop/src/notifications/classification.rs:160-172` 已优先使用 `notification_hint.preview_text` 作为 `ChatPermission` 弹窗正文，无需改 Rust 代码。
- **无 Agent Context / 内置 Skill 变化**：改动不触及系统提示词、记忆投影或 `packages/personal-assistant/assets/skills/`（已检索确认内置 Skills 无审批卡格式约定）；外部 CLI 超时返回的拒绝文本与 DSH 既有 `'Worker approval timed out.'` 保持同一工具拒绝契约，无需新增 `agent-context-review`。

### 可复用能力

- **复用 `packages/product-contracts/src/approval.ts`**：`approvalDefaults.askTimeoutSec`（默认 `600` 秒）已作为权威超时常量被 DSH 使用，`cli-main-runtime` 直接复用该配置与默认值，避免两套超时口径。
- **复用 `packages/cli-runtime/src/drivers/drivers.ts` 的 `actionTarget`**：已在源头过滤文件内容并仅保留目标参数（`Path`/`path`/`command`/`url` 等），继续复用作为脱敏入参基础。
- **复用 `src/IM/frontend/src/features/chat/components/event-source-proposal-card.tsx` 与 `credential-request-card.tsx` 浅色卡片体系**：沿用 `rounded-2xl border border-[var(--im-border)] bg-white p-4 shadow-xs`、语义色状态胶囊（`bg-emerald-50` / `bg-amber-50` / `bg-rose-50` / `bg-slate-100`）和清晰的按钮主次，与同聊天流其他系统卡片保持视觉一体。
- **复用 `src/IM/shared/*-vectors.json` 跨端测试向量模式**：与 `agent-status-vectors.json`、`credential-handoff-vectors.json` 一致，用共享 JSON 向量锁死 TypeScript 与 Swift 的动作标题、目标提取、终态徽章与旧卡兼容一致性。
- **改造 `src/IM/frontend/src/features/chat/components/permission-card.tsx` 与 `src/IM/ios/NanoIM/Features/Chat/ChatMessageView.swift`（`ChatPermissionCard`）**：在其现有组件边界上原地升级，不引入平行的第二套权限卡片组件。
- **不复用 `worker-permission-cards.ts` 现有的 `${card.question}\n\n${outcomeLabels[decision]}` 文本拼接**：改由共享 `formatPermissionMessagePreview` 生成简洁可读的列表预览与搜索文本。

### 相关历史

- `feat-434` / `feat-440`：确立了单线程工具审批在 `resolved` 时并入 `ToolCallsPanel` 的闸门区、以及 Web 端拒绝理由输入框契约；本单保留单线程终态收进工具面板的轻量原则，同时把无工具面板的独立审批卡拆回持久终态审计卡，并把工具行闸门区细化到区分超时与取消。
- `feat-1168` / `feat-1201`：完善了外部 CLI 主运行引擎与自定义 ACP v1 引擎（`acp:<slug>`）接入与审批策略边界；本单补齐 ACP 标准字段呈现与 `cli-main-runtime` 超时闭环。

## 架构总览

本方案在 `@nano/product-contracts` 引入单一语义呈现层 `permission-presentation`，并打通“外部引擎标准字段采集 → 节点同源超时收尾 → IM 中心结构化落库与可读预览 → 全端统一卡片与 Work/工具行渲染”全链路：

```mermaid
flowchart LR
  subgraph Runtime["外部引擎与 DSH 运行时"]
    ACP["acp-driver (Antigravity / acp:*)<br/>kind + locations + title + target"]
    CLI["cli-main-runtime<br/>本地 askTimeoutSec 定时器<br/>工作区越界真实判定"]
    DSH["dsh-integration<br/>askWorkerOwner 干净元数据<br/>waitForApproval"]
  end

  subgraph Shared["@nano/product-contracts"]
    PP["permission-presentation.ts<br/>ACP优先语义推导 / 预览短句 / 旧卡解析"]
    VEC["src/IM/shared/<br/>permission-presentation-vectors.json"]
  end

  subgraph Bridge["节点与 IM 中心"]
    WA["personal-assistant<br/>worker-approvals / single-thread"]
    IM["im-server<br/>worker-permission-cards<br/>notification-projector<br/>message-records"]
  end

  subgraph Clients["多端呈现"]
    WEB["Web / Desktop 共享前端<br/>PermissionCard / WorkPermissionNotice / ToolCallsPanel"]
    IOS["iOS 原生 SwiftUI<br/>ChatPermissionPresentation / ChatPermissionCard"]
  end

  ACP --> CLI
  CLI --> WA
  DSH --> WA
  PP --> WA
  PP --> IM
  PP --> WEB
  VEC -.双端向量一致性.-> PP
  VEC -.双端向量一致性.-> IOS
  WA --> IM
  IM --> WEB
  IM --> IOS
```

**Before vs After**：
- **Before**：`cli-main-runtime` 与 `dsh-integration` 在源头拼接裸 JSON 到 `summary`/`reason`；`im-server` 把同一裸 JSON 同时写入 `messages.content` 与 `card.question`；Web 终态删除卡片只留灰气泡，iOS 终态双显示并误显绿勾 + `timed_out`；`cli-main-runtime` 无超时定时器导致超时后 `cli-ledger.sqlite3` 挂起。
- **After**：源头传递标准 ACP/工具结构化元数据并移除裸 JSON 拼接；`cli-main-runtime` 按 `askTimeoutSec` 本地超时并回传标准拒绝回执；独立审批卡在 Web/Desktop/iOS 隐藏重复灰气泡并在全部 5 种终态保持低噪审计卡，旧消息自动解析兼容；列表预览、通知、Work 视图与单线程工具行全链路统一语义。

## 关键决策

### 1. 采用“标准 ACP v1 优先 + 全运行时兼容”的共享语义呈现模块（`@nano/product-contracts/permission-presentation` + 共享向量）
- **理由**：标准 ACP v1 的 `session/request_permission` 已提供 `toolCall.kind`（`edit` / `delete` / `move` / `execute` / `fetch` / `read` / `search` / `other`）、`toolCall.locations` 与 `toolCall.title`。以标准 ACP 字段为第一优先级，再结合 `tool_name` 与脱敏 `tool_input` 精细化，使内置 Antigravity、任意自定义 `acp:<slug>` harness，以及 Codex / Claude Code / DSH / MCP 工具全部免硬编码即可生成自然语言标题与关键目标。同一纯函数模块供 `personal-assistant`、`im-server`、Web/Desktop 前端直接复用，iOS Swift 实现通过 `src/IM/shared/permission-presentation-vectors.json` 校验完全一致。
- **拒绝备选**：在后端把中文文案拼死写入 `question` 字段。该做法无法随客户端语言实时切换中英文，且会导致历史旧卡无法自动改善。
- **风险**：部分第三方 ACP harness 可能传泛化的 `kind: "other"` 或把长说明塞进 `title`。应对：`title` 做长度截断与去重检查（若与 `tool_name` 或裸 JSON 重复则忽略），并从 `locations` 与 `tool_input` 兜底提取单行关键目标。

### 2. 分离请求背景（`request_reason` / `reason_code`）与用户决策理由（`decision_reason`），保持向后兼容
- **理由**：当前 `apps/im-server/src/conversation-actions.ts:483` 在提交审批时会把用户填写的拒绝理由（或 `null`）直接覆盖到 `card.reason`，抹掉原本的审批触发原因。引入可选字段 `action_kind`、`action_title`、`locations`、`reason_code`（当前确定性枚举仅 `'outside_workspace'`）、`request_reason` 与 `decision_reason`：提交时同步写 `decision_reason`（继续保留 `reason` 字段兼容既有消费方与 `invalidated` 场景），同时在 `cli-main-runtime` 仅当宿主用 `path.resolve` + `path.relative` 确切判定目标位于 `cfg.workspace` 之外时才设置 `reason_code: 'outside_workspace'`，不编造 ACP 未提供的触发原因。
- **拒绝备选**：把触发原因和拒绝理由都复用单一 `reason` 字段。会导致用户拒绝留空时清掉原触发原因，或终态回显错把触发原因当成用户拒绝理由。
- **风险**：`worker-permission-cards.ts` 重试幂等校验需同步比较关键字段；应对：仅对节点发出的稳定核心字段做一致校验（`question` / `tool_name` / `tool_input` / `worker` / `expires_at`），新增可选展示字段在同一次请求中天然稳定。

### 3. 独立审批卡在 Web/Desktop 与 iOS 统一为连续浅色卡片生命周期，隐藏重复气泡正文并自然兼容历史旧卡
- **理由**：独立审批卡（`Boolean(card.worker)` 或所属消息无 `tool_calls` 面板）没有可承接终态的工具调用行，因此终态（`allow_once` / `deny` / `timed_out` / `cancelled` / `unavailable`）必须原地收敛为紧凑、低饱和度的终态审计卡（按钮与输入框收起，保留动作标题、关键目标、用户拒绝理由回显及可折叠「查看详情」）。当消息是纯独立审批卡载体（仅承载 `permission_requests` 且无普通正文/附件/过程）时，Web `message-contents.tsx` 与 iOS `ChatMessageView.swift` 不再在卡片上方重复渲染 `message.content`；`message.content` 专职承载可读短句供会话列表预览、全文搜索、系统通知与旧端兜底。Web/Desktop 待决态采用与 `CredentialRequestCard`/`EventSourceProposalCard` 同源的浅色卡片体系及**方案 A**（按钮区旁提供轻量的“附带拒绝说明”折叠触发，点击原地展开单行选填输入框，不常驻厚重暗色多行框），iOS 保持现有一键按钮 + 次级「附带说明」Sheet。
- **拒绝备选**：(a) 保留 Web 终态 `return null` 仅美化灰气泡文案——无法提供结构化目标、终态徽章与折叠详情；(b) 给历史旧消息写一次性 SQLite 迁移——风险高且不必要，因为旧消息的 `permission_requests[0]` 已持久保存 `tool_name`、`tool_input`、`status`、`decision`，前端/iOS 优先从结构化字段推导呈现（并能识别剥离旧版 `write_file {...}` / `"label" (runtime, id) · tool\n{...}\nWorker requested permission.` 模板串），即可让历史记录无痛变干净。
- **风险**：前端既有单测（如 `permission-card.test.tsx`）曾断言 `resolved` 时卡片返回 `null` 与常驻 `textarea`。应对：明确区分**单线程内嵌卡**（`!request.worker && hasToolCalls`，`resolved` 仍收起交由 `ToolCallsPanel`）与**独立审批卡**（`Boolean(request.worker) || !hasToolCalls`，`resolved` 渲染紧凑终态审计卡），并同步更新组件测试与 `docs/specs/im/tool-timeline.md` delta-spec。

### 4. 为 `cli-main-runtime` 补齐同源本地审批超时闭环，对齐 DSH `waitForApproval`
- **理由**：当前 `cli-main-runtime.ts` 的 `requestOwnerApproval` 无本地定时器，而 IM 中心端 `workerPermissions.expire()` 仅收敛数据库与推送给客户端，不向节点发拒绝，导致 10 分钟后卡片显示“已超时”而节点 `pendingApprovals` 与 ACP `session/request_permission` 永久悬空、`cli-ledger.sqlite3` 停在 `tool/call`。修复方案：`requestOwnerApproval` 读取 `cfg.approval?.askTimeoutSec ?? approvalDefaults.askTimeoutSec`，计算 `expiresAt = this.nowMs() + timeoutSec * 1000` 并随 `approval.request` 下发（`worker-approvals.ts` 已优先消费 `request.expiresAt`）；同时启动 `unref()` 定时器（在 `approval.answer`、`abort` 或运行时停止时 `clearTimeout`）。超时触发时原子移除 `pendingApprovals`、以 `'timed-out'` resolve、发出 `approval.resolved { outcome: 'timed_out' }`，并由 `handleCliNativePermission` 返回 `{ allow: false, reason: 'Owner approval timed out; the action was not executed.', report: true }`。`acp-driver.ts` 收到后发送标准 ACP `reject_once`，释放 `pendingPermissionIds`，CLI 正常输出 `tool_end` 写入 `cli-ledger.sqlite3` 的 `tool/result` 并体面收尾本轮。IM 中心端 `workerPermissions.expire()` 继续保留作为节点离线/重启的权威兜底。
- **拒绝备选**：由 IM 中心端 `expire()` 通过中继反向向节点发一条超时命令。节点可能在过期时离线或处于不同 epoch，单靠中心反向通知无法保证节点侧收尾；以节点本地同源定时器为主 + 中心端 `expire()` 为兜底，与 DSH 现有成熟架构完全一致。
- **风险**：节点时钟与中心端时钟可能有轻微偏差，用户在临界秒数点击可能遇到竞态。应对：双方已有幂等与过期校验（中心 `authorize` 校验 `expires_at <= Date.now()`，节点 `worker-approvals.ts` 校验 `Date.now() >= expiresAt` 且已决请求返回错误），迟答绝不会复活执行。

### 5. 单线程内嵌工具行区分「已授权 / 已拒绝 / 审批超时 / 审批已取消 / 审批失效」
- **理由**：`apps/im-server/src/message-records.ts` 的 `withHumanApproval` 当前仅匹配带 `decided_by` 的 `allow_once` / `deny`，非允许终态（超时/取消/不可用）在单线程工具行里会缺失明确审批来源或被误解为用户拒绝。扩展 `withHumanApproval` 与 `ToolApproval` 类型支持 `user_allow` / `user_deny` / `approval_timed_out` / `approval_cancelled` / `approval_unavailable`（历史缺失审批记录的 `reason === 'denied'` 继续回退为 `user_deny` 保持兼容），同步更新 Web `ToolCallsPanel`、`agent-work-presenters.tsx` 与 iOS `ChatMessageView.swift` 工具行展示。
- **拒绝备选**：保持所有未通过审批的工具统一显示「已拒绝」。会让用户误以为自己或分类器主动拒绝了操作，而非无人值守超时或任务中止。

### 6. 原型边界判定：不新建独立 `prototype.html`，直接复用既有卡片体系并在 Gate 4 真客户端走查
- **理由**：按 `frontend-experience-review` 原型判断边界，本变更不引入新页面、新导航流或未定布局，而是将既有 `PermissionCard` 纳入 Crewden 现行浅色聊天卡片体系（对齐 `CredentialRequestCard` 与 `EventSourceProposalCard`），且用户已在需求对齐阶段确认了信息层级、5 态徽章、折叠详情与方案 A 轻量化拒绝理由入口；iOS 按规范默认跳过 HTML 原型。Gate 4 将通过 `frontend-experience-review` 在真实 Web 聊天与 Work 界面核实全部状态、中英文与窄屏排版，并结合 iOS 编译、跨端向量测试与必要模拟验证收口。

## 接口与数据流

### 1. 共享语义呈现接口（`packages/product-contracts/src/permission-presentation.ts`）

```ts
export type PermissionActionCategory =
  | 'write_file'
  | 'edit_file'
  | 'delete_file'
  | 'move_file'
  | 'read_file'
  | 'search'
  | 'execute_command'
  | 'web_fetch'
  | 'computer_use'
  | 'send_message'
  | 'mcp_tool'
  | 'generic_tool';

export type PermissionTerminalOutcome =
  | 'allow_once'
  | 'deny'
  | 'timed_out'
  | 'cancelled'
  | 'unavailable';

export type PermissionReasonCode = 'outside_workspace';

export interface PermissionPresentationInput {
  tool_name?: string | null;
  tool_input?: unknown;
  question?: string | null;
  action_kind?: string | null;
  action_title?: string | null;
  locations?: readonly string[] | null;
  reason_code?: string | null;
  request_reason?: string | null;
  decision_reason?: string | null;
  reason?: string | null;
  status?: string | null;
  decision?: string | null;
  worker?: {
    workerId?: string;
    label?: string;
    runtime?: string;
    runtime_display_name?: string | null;
    runtimeDisplayName?: string | null;
    isMainAgent?: boolean;
  } | null;
  expires_at?: number | null;
}

export interface PermissionPresentation {
  category: PermissionActionCategory;
  /** 本地化动作标题，例如「申请写入文件」/ "Request to write file" */
  title: string;
  /** 关键目标单行摘要（文件路径、命令描述/命令、URL、目标对象等），无则 null */
  target: string | null;
  /** 面向用户的简短原因（仅在存在真实原因如工作区外或显式说明时返回，过滤空话与裸 JSON） */
  contextReason: string | null;
  /** 用户拒绝时填写的理由（若有） */
  decisionReason: string | null;
  /** 规范化终态键；pending/submitted/invalidated 时为 null */
  terminalOutcome: PermissionTerminalOutcome | null;
  /** 终态/状态徽章文案（如「已超时 · 未执行」/ "Timed out · Not run"） */
  statusLabel: string;
  /** 状态视觉语义：'pending' | 'submitted' | 'allowed' | 'denied' | 'timed_out' | 'neutral' */
  statusTone: 'pending' | 'submitted' | 'allowed' | 'denied' | 'timed_out' | 'neutral';
  /** 列表预览 / 搜索 / 通知用可读短句 */
  previewText: string;
}

export function presentPermissionRequest(
  input: PermissionPresentationInput,
  locale: 'zh' | 'en',
): PermissionPresentation;
```

**优先级解析规则（含标准 ACP v1 与历史旧卡兼容）**：
1. **解包归一化目标对象**：若 `tool_input` 形如 ACP `{ kind, title?, input: {...}, locations? }`，同时提取 `nestedKind = tool_input.kind`、`nestedTitle = tool_input.title`、`nestedLocations = tool_input.locations` 与 `args = tool_input.input`；否则 `args = tool_input`。
2. **动作类别判定（ACP `kind` 优先 + `tool_name` 精细化）**：
   - `kind === 'edit'`：若 `tool_name` 命中写新建类（`write_file` / `write` / `create_file`）→ `write_file`，否则 → `edit_file`；
   - `kind === 'delete'` → `delete_file`；`kind === 'move'` → `move_file`；`kind === 'execute'` → `execute_command`；`kind === 'fetch'` → `web_fetch`；`kind === 'read'` → `read_file`；`kind === 'search'` → `search`；
   - 无标准 `kind` 或 `kind === 'other'` 时，按 `tool_name` 映射（`write`/`write_file`、`edit`/`apply_patch`、`bash`/`run_command`/`command`/`shell`、`computer_use`、`send_message`/`thread_reply`、`web_fetch`、`mcp__*` 等）；仍未知则 `generic_tool`（标题为 `申请调用工具 <tool_name>`，若存在有意义的短 `action_title` 且不是裸 JSON 则直接复用）。
3. **关键目标提取**：
   - 文件类：优先 `locations[0]`（含 ACP `locations` 数组），其次 `args.Path` / `args.path` / `args.file_path` / `args.target` / `args.paths[0]` / `args.files[0]`（多路径时附 `+N`）；
   - 命令类：优先 `args.description`（自然语言描述），其次 `args.command` / `args.CommandLine` / `args.command_line` / `args.commandLine` / `args.cmd` / `args.program`；
   - 网络/电脑/消息类：优先 `args.url` / `args.host` / `args.target` / `args.query` / `args.action`；
   - 若旧卡 `tool_input` 为空且 `question` 包含旧式 `toolName {json}`，尝试安全提取内嵌 JSON 的目标字段，绝不把原始 JSON 原样回显为 `target` 或 `contextReason`。
4. **原因过滤**：
   - `reason_code === 'outside_workspace'` → 本地化「目标位于当前工作区外」/ `"Target is outside the current workspace"`；
   - 否则读取 `request_reason`（或尚未被提交覆盖的 `reason` / 非模板 `question`），**显式过滤**已知机器占位串（`"Worker requested permission."`、`"Permission required for ..."`、以 `{` 或 `toolName {` 开头或含 `\n{` 裸 JSON 的旧模板字符串），无真实原因时返回 `null`。
5. **用户拒绝理由**：优先读 `decision_reason`；兼容旧数据时，仅当 `status === 'resolved' && decision === 'deny'` 且 `reason` 非空且不等于机器占位/旧模板串时视为用户拒绝理由。

### 2. 扩展字段与运行时契约（完全向后兼容）

- `packages/product-contracts/src/chat.ts`（`ChatPermission` 新增可选字段）：
  - `action_kind?: string; action_title?: string; locations?: string[]; reason_code?: string; request_reason?: string | null; decision_reason?: string | null; expires_at?: number;`
  - `ChatToolCall.approval` 扩展取值：`'user_allow' | 'user_deny' | 'approval_timed_out' | 'approval_cancelled' | 'approval_unavailable'`。
- `packages/product-contracts/src/runtime-notification.ts`（`'approval.request'`）：允许透传上述可选语义字段（schema 保持 `decodeRuntimeNotification` 保留扩展字段的特性，并显式声明 `actionKind` / `actionTitle` / `locations` / `reasonCode` / `requestReason` 可选校验）。
- `packages/cli-runtime/src/mcp/security-gate.ts`：`HostApprovalDecision = 'allowed-once' | 'rejected' | 'timed-out'`；`HostApprovalRequest` 新增可选 `actionKind?`、`actionTitle?`、`locations?`、`reasonCode?`、`requestReason?`。

### 3. 核心时序：ACP 审批发起 → 超时本地收尾与 IM 同步

```mermaid
sequenceDiagram
  participant CLI as Antigravity / acp:<slug>
  participant DRV as acp-driver.ts
  participant RT as cli-main-runtime.ts
  participant WA as worker-approvals.ts
  participant IM as im-server (WorkerPermissionCards)
  participant UI as Web / Desktop / iOS

  CLI->>DRV: session/request_permission (toolCall: kind, title, locations, rawInput)
  DRV->>RT: onPermission(name, summary={kind, title, input, locations})
  RT->>RT: 判定 outside_workspace + 计算 expiresAt(askTimeoutSec) + 启动本地定时器
  RT->>WA: emit approval.request (结构化字段 + expiresAt, 无裸JSON)
  WA->>IM: node.streaming_delta (worker_permission_request)
  IM->>UI: permission.request + 可读 preview_text (无重复灰气泡)

  alt 用户在有效期内允许或拒绝
    UI->>IM: POST /permissions/:id (decision, reason?)
    IM->>WA: permission_response (写入 decision_reason, 保留 request_reason)
    WA->>RT: approval.answer -> 清除定时器, resolve
    RT->>DRV: { allow, reason } -> reply(allow_once / reject_once)
    RT->>WA: emit approval.resolved
    WA->>IM: permission_resolved -> 卡片原地收敛为「已允许」或「已拒绝 · 未执行」
  else 超过 askTimeoutSec 无人处理
    RT->>RT: 本地定时器触发 -> 删除 pendingApprovals, resolve('timed-out')
    RT->>DRV: { allow: false, reason: 'Owner approval timed out; the action was not executed.' }
    DRV->>CLI: JSON-RPC result { outcome: 'selected', optionId: reject_once }
    CLI->>DRV: tool_call_update(completed/failed) -> cli-ledger 落账 tool/result
    RT->>WA: emit approval.resolved { outcome: 'timed_out' }
    WA->>IM: permission_resolved (timed_out) -> 卡片原地收敛为「已超时 · 未执行」
    IM->>UI: permission.resolved + message.completed (更新可读 preview)
    CLI->>UI: 助手正常结束本轮并可向用户交代超时未执行
  end
```

### 4. 独立审批卡与内嵌审批卡渲染分流规则

- **独立审批卡判定**：`const isStandalonePermissionMessage = (message.permission_requests?.length ?? 0) > 0 && !(message.tool_calls?.length) && !(message.thinking?.length) && !(message.background_returns?.length) && !(message.reply_process?.length) && !(message.attachments?.length) && !message.interactive && !message.task_cards?.length && (message.permission_requests!.some(r => Boolean(r.worker)) || isLegacyPermissionFallbackContent(message.content, message.permission_requests!));`
  - **Web（`message-contents.tsx`）与 iOS（`ChatMessageView.swift`）一致遵守**：
    - 若 `isStandalonePermissionMessage` 为真：隐藏外层 `message.content` 文本气泡，**保留渲染所有状态（含 `resolved`）的 `PermissionCard` / `ChatPermissionCard`**；
    - 若为假（即单线程助手挂载在普通回复/工具过程上的审批卡）：正文与 `ToolCallsPanel` 正常渲染，待决/提交中/失效时渲染卡片，`resolved` 时收起卡片由 `ToolCallsPanel` 闸门区呈现具体终态（已授权 / 已拒绝 / 审批超时 / 审批已取消 / 审批失效）。

## 五端对齐矩阵

| 平台 | 处置方式 | 说明 | 验证投影 |
|---|---|---|---|
| `Web` | `native-sync` | 升级 `PermissionCard`（浅色现代卡片、ACP/工具人话标题与目标摘要、折叠详情、方案 A 轻量选填拒绝理由、独立审批卡 5 态紧凑审计卡与旧卡兼容）、`message-contents.tsx`（独立审批卡隐藏重复灰气泡）、`WorkPermissionNotice`（共享摘要与 5 态徽章）、`ToolCallsPanel`/`tool-presentation.ts`/`agent-work-presenters.tsx`（单线程工具行区分拒绝/超时/取消/失效）及中英 i18n | `pnpm --filter im-frontend test` + 隔离环境真实浏览器走查与录屏/截图 |
| `Desktop (macOS)` | `shared` | 桌面主窗口直接复用 `src/IM/frontend`；原生通知 `apps/desktop/src/notifications/classification.rs:160-172` 已优先读取 `notification_hint.preview_text`，随 IM 中心输出可读短句自动受益，无需改动原生 Rust 源码 | 随 Web 前端验证、`im-server` 通知投影测试及 `cargo test --manifest-path apps/desktop/Cargo.toml --lib notifications` 回归验证 |
| `Desktop (Windows)` | `shared` | 同 macOS：主窗口共享 `src/IM/frontend`，原生通知共享 `classification.rs` 的 `preview_text` 路径，无平台差异 | 同上 |
| `iOS` | `native-sync` | 新增 `ChatPermissionPresentation.swift` 对齐共享向量，升级 `ChatModels.swift` 与 `ChatMessageView.swift`（独立审批卡隐藏重复灰气泡、ACP/嵌套目标提取、5 种终态正确 SF Symbol/语义色/中英标签替代绿勾与 `timed_out`、单线程工具行区分审批终态、历史旧卡兼容） | 共享向量 `permission-presentation-vectors.json` 双端测试 + `NanoIMTests` 编译与单元测试（如本机模拟器可用补跑视觉核对） |
| `Node (macOS / Windows / Linux)` | `shared` | `apps/node/src/local-work-projection.ts` 已原样透传 `permission_request`，无需改宿主壳层；所有运行时与协议改造落在共享工作区包 `packages/cli-runtime`、`packages/dsh-integration`、`packages/personal-assistant` 与 `packages/product-contracts`，三系统节点自动共享 | `packages/product-contracts`、`packages/cli-runtime`、`packages/dsh-integration`、`packages/personal-assistant` 全量相关 Vitest 套件（含 ACP 超时收尾落账与防迟答复活测试） |

## 本次审查安排

| 审查编组 | 必须回答的问题 / 对应目标 | 能力与使用阶段 | 证据方法、范围与共享定位 |
|---|---|---|---|
| 编组 1：架构、契约、超时收尾与双端代码审查 | 1. `@nano/product-contracts/permission-presentation` 是否按标准 ACP v1（`kind`/`locations`/`title`）优先解析、兼容 Codex/Claude/DSH/旧卡且与 iOS `ChatPermissionPresentation.swift` 100% 通过共享向量；<br>2. `cli-main-runtime` 本地 `askTimeoutSec` 超时定时器是否在超时时正确向 ACP 回发 `reject_once`、`cli-ledger.sqlite3` 落账 `tool/result`、发出 `approval.resolved(timed_out)` 且防迟答复活，无资源泄漏；<br>3. `im-server` 是否分离 `request_reason`/`reason_code` 与 `decision_reason`、`messages.content` 与 `notification_hint.preview_text` 输出可读短句、`withHumanApproval` 准确区分非允许终态；<br>4. 依赖红线、五端对齐矩阵、delta-spec 归并准确性。 | `change-code-review`（Gate 4） | 完整 git diff + `pnpm` 相关包单测/集成测试 + `apps/im-server` E2E 测试 + `cargo test` 通知测试 + iOS `NanoIMTests` + `tests/contract/test_runtime_dependency_contract.py` + `scripts/docs-check` + `scripts/check_platform_parity.py`。 |
| 编组 2：真实产品前端体验与跨进程端到端旅程验收 | 1. 在真实隔离 Web IM（桌面宽屏 + 窄屏）中，待决态独立审批卡、展开详情、方案 A 拒绝理由、提交后 5 种终态（尤其 `已超时 · 未执行`）、历史旧裸 JSON 审批卡、Agent Work 审批行及单线程工具过程行是否自明、视觉协调、无重复灰气泡与无裸 JSON 暴露；<br>2. 真实外部引擎/ACP 审批超时端到端旅程：发起工作区外写文件审批 → 超时自动收尾 → 验证目标文件未写入、卡片收敛为「已超时 · 未执行」、会话列表预览可读、且助手轮次正常收尾不再挂起。 | `frontend-experience-review` + `product-journey-review`（Gate 4，共享同一隔离运行现场） | 隔离栈 `./scripts/e2e-up.sh` + 真实浏览器操作与代表性截图（含桌面/窄屏、待决/终态/Work/单线程、中英文）+ 关键旅程录屏 + 后台 ledger/文件副作用核实；验证完毕后按 `worktree-runtime.md` 回收隔离现场。 |

**关键旅程录屏**：**需要录制**。在隔离 Web 现场录制 1 条紧凑旅程（桌面视口 1280×800）：展示外部 ACP/CLI 助手发起写工作区外文件审批（待决态人话卡片 + 展开详情 + 方案 A 拒绝理由控件交互）→ 超时（使用短 `askTimeoutSec`）原地收敛为「已超时 · 未执行」审计卡（无灰气泡裸 JSON、会话列表预览可读）→ 切换至 Agent Work 视图确认审批行同步展示可读摘要与超时徽章。

## 契约层增量 (delta-spec)

- `gateway/tool-approval`: [`docs/specs/gateway/tool-approval.md`](../../../specs/gateway/tool-approval.md) → delta 见 [specs/gateway/tool-approval.md](specs/gateway/tool-approval.md)（补齐外部 CLI / 标准 ACP 主引擎与 Worker 审批的结构化自然语言元数据与同源本地超时拒绝收尾）。
- `im/tool-timeline`: [`docs/specs/im/tool-timeline.md`](../../../specs/im/tool-timeline.md) → delta 见 [specs/im/tool-timeline.md](specs/im/tool-timeline.md)（新增独立审批卡自然语言呈现与 5 种终态审计卡片契约，更新待决拒绝理由低摩擦交互与单线程工具行终态区分）。
- `im/agent-work`: [`docs/specs/im/agent-work.md`](../../../specs/im/agent-work.md) → delta 见 [specs/im/agent-work.md](specs/im/agent-work.md)（Work 审批记录行使用共享 ACP/工具语义摘要与统一 5 态终态标识）。
- `im/ios-client`: [`docs/specs/im/ios-client.md`](../../../specs/im/ios-client.md) → delta 见 [specs/im/ios-client.md](specs/im/ios-client.md)（iOS 独立审批卡不重复展示气泡正文、兼容 ACP 嵌套目标与旧卡、准确呈现 5 种终态与单线程工具行审批态）。
- `im/conversations-messages` & `im/desktop-client`: **no spec delta**（原契约已保证主人私聊投递、迟答失效及桌面原生通知直达，不改变路由与通知资格）。

## 风险与回退

- **风险 1（旧测试断言依赖旧字符串）**：`apps/im-server/tests/e2e/worker-permission-cards.test.ts` 与 `src/IM/frontend/src/features/chat/components/permission-card.test.tsx` 存在针对旧版 `${question}\n\n已超时` 和 `resolved => null` 的断言；实施时需区分单线程内嵌卡与独立审批卡，并同步更新对应单测与新增覆盖。
- **风险 2（独立审批卡隐藏气泡误伤含正文的普通消息）**：若一条消息既有助手正文又有 `permission_requests`（单线程场景），绝不能隐藏正文。应对：通过严格的 `isStandalonePermissionMessage` 条件（无工具调用/思考/附件且为 worker 卡或匹配纯审批兜底文案）界定，并用单测锁死单线程正文必展示。
- **风险 3（ACP harness 多样性）**：第三方 `acp:<slug>` 可能只提供 `locations` 或只提供 `title` 或私有 `rawInput` 字段。应对：在 `permission-presentation.ts` 与 `permission-presentation-vectors.json` 覆盖多种不完整 ACP 载荷，并保证任意载荷绝不抛错、绝不输出裸 JSON。
- **回退方案**：所有新增协议字段均为向后兼容可选字段，未执行任何数据库 schema 或数据迁移；如遇回归可直接回退本分支提交，不影响既有库表与节点协议兼容。

## 一次性部署迁移

无。升级前已落库的历史独立审批卡由展示层按已保存的 `permission_requests` 结构化字段自动兼容渲染，不涉及数据库迁移或运维停机操作。

## Runbook for Reviewer

| 服务 | 停止命令 | 启动命令 | 健康检查 |
|---|---|---|---|
| 隔离 IM + Node 栈（`e2e-up.sh`） | `./scripts/e2e-down.sh` | `pnpm -r --if-present build && ./scripts/e2e-up.sh --profile daily` | 读取 `.e2e-daily.json` 的 IM URL 执行 `curl -sf <im_url>/healthz` |

**Review 驱动方式**：
1. 自动化验证：运行受影响包的 Vitest（`product-contracts`、`cli-runtime`、`dsh-integration`、`personal-assistant`、`im-server`、`im-frontend`）、Desktop 通知 Rust 单测（`cargo test --manifest-path apps/desktop/Cargo.toml --lib notifications`）、iOS 共享向量与 `NanoIMTests`、架构红线测试（`pytest tests/contract/test_runtime_dependency_contract.py`）与文档/五端校验脚本（`./scripts/docs-check && python3 scripts/check_platform_parity.py --base-ref origin/develop`）。
2. 真实产品体验与端到端旅程验证：在隔离栈通过真实浏览器打开主人与助手 1:1 私聊及 Work 页面，覆盖桌面与窄屏视口、中英文切换、待决/允许/拒绝（含理由）/超时/取消/失效、旧裸 JSON 历史卡渲染，以及外部 ACP 引擎超时后目标文件未写入且后台轮次正常收尾的完整旅程，并回收 `./scripts/e2e-down.sh`。

**验收前置**：无外部收费账号或真实公网凭据前置；超时端到端旅程可使用隔离测试用轻量 ACP 桩脚本或受控短 `askTimeoutSec`（如 3–5 秒）在本地隔离环境可重复执行，验证后清理临时文件。

## Milestones

| ID | 标题 | 依赖 | 并行组 | 范围 | 退出标准 |
|---|---|---|---|---|---|
| `M1` | 权限审批卡语义抽象、全端终态闭环与外部 CLI/ACP 超时收尾 | — | A | `packages/product-contracts/src/{permission-presentation.ts,chat.ts,chat-codec.ts,runtime-notification.ts,index.ts}`、`packages/product-contracts/package.json`、`src/IM/shared/permission-presentation-vectors.json`、`packages/cli-runtime/src/{drivers/acp-driver.ts,mcp/security-gate.ts,runtime/cli-main-runtime.ts}`、`packages/dsh-integration/src/index.ts`、`packages/personal-assistant/src/{worker-approvals.ts,single-thread.ts}`、`apps/im-server/src/{worker-permission-cards.ts,conversation-actions.ts,notification-projector.ts,message-records.ts}`、`src/IM/frontend/src/{features/chat/chat-types.ts,features/chat/components/permission-card.tsx,features/chat/components/message-contents.tsx,features/chat/components/tool-presentation.ts,features/chat/components/tool-calls-panel.tsx,features/settings/agents/agent-work-controls.tsx,features/settings/agents/agent-work-presenters.tsx,styles/global.css,i18n/zh.json,i18n/en.json}`、`src/IM/ios/NanoIM/Features/Chat/{ChatModels.swift,ChatPermissionPresentation.swift,ChatMessageView.swift}` 及对应各端测试 | `[reviewer]` 1) Web/Desktop 真实界面中，外部 CLI/ACP（含自定义 `acp:<slug>`）与外部 Worker 审批卡在待决态呈现浅色现代卡片、人话动作标题、关键目标、按需展开详情与方案 A 轻量化拒绝理由入口，且无重复灰气泡与裸 JSON；2) 5 种终态（已允许 / 已拒绝 · 未执行 / 已超时 · 未执行 / 已取消 · 未执行 / 已失效 · 未执行）在聊天流、Work 视图、列表预览与通知中中英文清晰一致，历史旧裸 JSON 审批卡刷新后自动以可读审计卡呈现；3) 外部 CLI/ACP 审批超时后目标操作未执行、后台返回标准拒绝回执且工具调用与本轮正常收尾不挂起，迟答无法复活；4) 单线程内嵌审批卡视觉统一且工具行准确区分已授权/已拒绝/审批超时/已取消；5) iOS 原生侧通过共享向量与卡片渲染测试，终态不再重复展示灰气泡或绿勾/英文枚举。<br>`[worker]` 1) 所有受影响包单测/集成测试、`im-server` E2E、Desktop 通知单测、iOS `NanoIMTests`（及共享向量一致性）、`test_runtime_dependency_contract.py`、`./scripts/docs-check`、`check_platform_parity.py`、`check_source_size.py` 全部通过；2) 在隔离现场保存覆盖桌面/窄屏、待决/5 终态/旧卡/Work/单线程的真实截图及 1 条关键旅程录屏，并完成隔离资源回收；3) 按 `specs/` 归并长青契约并更新包入口索引。 |
