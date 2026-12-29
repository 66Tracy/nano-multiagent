# feat-1247: 助手配置异常态、删除围栏恢复、开关即时反馈与报错归因体验对齐 — 技术方案

> 对齐: spec.md v1

## Changelog

## 现状分析

### 涉及范围

- **DSH 删除集成（`packages/dsh-integration/`）**：
  - `src/agent-deletion.ts`：负责普通 Agent 的历史会话校验（`history()`）、清理计划（`plan()`）、不可逆清理（`purge()`）及持久化围栏表 `storages/nano_agent_deletion/owners`。
  - `src/index.ts`：暴露 runtime RPC `agent.deletion.history` / `agent.deletion.plan` / `agent.deletion.purge`。
- **Node 节点运行与配置/删除控制面（`apps/node/`）**：
  - `src/agent-deletion.ts`：持久化删除账本 `AgentDeletionLedger`（`${configPath}.deletions.sqlite3`）与状态机 `NodeAgentDeletions`。
  - `src/agent-lifecycle-host.ts`：组装 `NodeAgentDeletions` 的 `assertStopped` / `plan` / `purge` / `finalize` / `report` 回调。
  - `src/agent-configuration-service.ts`：节点配置校验与 `resolve()` 中的删除围栏拦截（当前第 251 行抛无 `error_code` 的普通 `Error('Agent deletion requested')`）。
  - `src/relay-session.ts`、`src/runtime-hosts.ts`、`src/runtime-partitions.ts`：节点注册 ACK 同步 `agent_deletions`、启动围栏过滤与运行路由拦截。
  - `src/configuration.ts` & `src/platform-io.ts`：`removeAgent()`、`removeDirectorySafely()` 与 Windows `renameWithRetry()`。
- **共享契约（`packages/product-contracts/`）**：
  - `src/agent-deletion.ts`、`src/im-settings-http.ts`、`src/im-gateway-inputs.ts`、`src/im-chat-frames.ts`、`src/runtime-control-rpc.ts`：删除状态视图、上报字段、注册 ACK 字段与运行时回滚 RPC 声明（同步生成客户端契约产物）。
- **IM 中心服务（`apps/im-server/`）**：
  - `src/schema.sql` & `src/agent-deletion.ts`：`agent_deletions` 表、删除预检 `eligibility()`、`POST /deletion`、`POST /deletion/retry`、`reportAgentDeletion()`，以及跨模块删除阻断查询（`control.ts`、`agent-lifecycle.ts`、`work.ts`、`trajectory.ts`、`channels.ts`、`event-sources.ts`、`personal-agent-management.ts`、`event-source-proposals.ts`）。
  - `src/control.ts`：`diffPendingConfigKeys()`、`safeRejections` 白名单与 `gateway_applied` 创建恢复校验（当前第 703–706、922–939 行）。
  - `src/gateway-registration.ts` & `src/gateway.ts`：注册 ACK 下发 `agent_deletions` / 已知删除集合及接收节点删除上报/孤儿同步。
- **Web / Desktop 共享前端（`src/IM/frontend/src/features/settings/agents/`）**：
  - `agent-capability-queue-store.ts`、`agent-behavior-fields.tsx`、`use-agent-settings-state.ts`、`agent-detail-page.tsx`：Feature 开关 Optimistic UI、可反拨队列、错误映射与展开式诊断。
  - `agent-config-toast-store.ts`、`agent-config-toast-host.tsx`、`runtime-verification.tsx`、`agent-deletion.tsx`：配置结果 Toast 自回显抑制与主动作排序、删除确认与状态横幅。
- **原生 iOS 客户端（`src/IM/ios/NanoIM/Features/Agents/`）**：
  - `AgentCapabilityQueueStore.swift`、`AgentConfigView.swift`、`AgentLifecycleView.swift`、`RuntimeVerification.swift`、`AgentModels.swift`：同步开关即时反拨队列、结构化错误人话文案、删除确认与失败态收口。

### 既有约束

- **架构边界（`AGENTS.md` / `SPEC.md`）**：
  - `apps/node` 仅经 `@nano/dsh-integration` 已声明公开 exports 与 stdio runtime RPC 通信；PA / Channels / IM 不 import DSH。
  - 删除契约与 `agent_deletions` 不可在未确认停止或无 witness 时删除专用工作区；默认不勾选专用工作区。
  - 不为单次历史数据清理编写破坏性自动迁移脚本；旧版残留的孤儿状态必须通过幂等、可审计的运行时对账处理。
  - 所有共享契约变更须运行契约生成脚本（`pnpm generate:contracts` / `test_client_contract_parity.py`）并满足五端对称门禁。
- **安全与体验底线（`spec.md`）**：
  - 未动数据前失败必须自动回滚围栏且免重启恢复；已进入破坏性清理后失败（`purged === true`）禁止提供恢复使用，仅引导重试完成清理。
  - `runtimeRecoveryReason(code)` 摘要文案不直接把未经映射的原始私有异常拼入主标题，原始技术细节统一折叠于可展开诊断区域。

### 可复用能力

- **继续使用并扩展**：
  - `apps/node/src/platform-io.ts` 的 `renameWithRetry`：已有 Windows `EPERM`/`EBUSY`/`EACCES` 退避重试，扩展其重试窗口并补充删除前句柄释放。
  - `src/IM/frontend/src/features/settings/agents/agent-capability-queue-store.ts` 与 iOS `AgentCapabilityQueueStore.swift`：已有每 Agent FIFO 乐观投影与单调 `profile_version` 保护，在此基础上补齐每项唯一 ID、允许 `waiting_idle`/`verifying` 态下继续入队反拨（last-write-wins）与结构化错误映射。
  - `apps/im-server/src/control.ts` 的 `safeRejections` 与 `readLiveConfig`：已具备安全错误码白名单和实时配置读取能力，直接复用做结构化错误码放行与 `gateway_applied` 路径漂移核实。
  - `apps/node/src/agent-deletion.ts` 的 `AgentDeletionLedger` 与 `packages/dsh-integration/src/agent-deletion.ts` 的 `SessionDeletion`：在现有账本与围栏上补齐受保护的未清理态 `rollback/remove`，不引入第二套删除状态存储。
- **不使用 / 不新建**：
  - 不新建独立“状态修复向导页”或额外诊断页面；全部就地集成在既有助手设置页、能力卡片与删除横幅中。
  - 不修改随包内置 Skill（经核对 `packages/personal-assistant/assets/skills/nanoassistant-docs/references/web-im-and-agents.md` 与 `nano-agent-management/SKILL.md`，本次不改变任何工具 schema 或模型决策提示）。

### 相关历史

- `feat-1216-agent-deletion-ux-and-pa-deletion`：引入运行中一键停止并删除流程、`AgentDeletionStatus` 横幅与 `AgentDeletionDialog`，但保留了 `POST /deletion` 对 `agent_config_operations` 的无条件 `409` 拦截，且未区分未动数据失败与半删失败。
- `feat-1135`：引入能力开关即时提交队列、`waiting_idle` 后台收敛与右上角结果 Toast，但保留了 `waiting_idle`/`verifying` 态单开关 `disabled` 锁定、冷缓存整片锁死以及 Toast 仅抑制 `abilities`/`automation` 页且优先取 `feature:` 主语的缺陷。
- `bugfix-1217`：已处理部分配置等待与删除交互细节，但未触及 DSH `cwd` 精确字符串比对、节点围栏回滚及 `gateway_applied` 迁移路径收敛。

## 架构总览

```mermaid
flowchart LR
  subgraph Client["Web / Desktop / iOS"]
    UI["Settings & Abilities UI\n(Optimistic Queue + Error Formatter)"]
    DEL_UI["Deletion Dialog & Banner\n(Pre-check + Stage-aware Retry)"]
    TOAST["Background Toast\n(Main-Action Priority + Self-Echo Suppress)"]
  end

  subgraph IM["apps/im-server"]
    CTRL["control.ts\n(Path-normalized Recovery +\nStructured safeRejections +\nMain-Action changedKeys)"]
    IM_DEL["agent-deletion.ts\n(Safe-Scope Pre-check +\npurged Two-Stage Fence)"]
    REG["gateway-registration.ts\n(Known Deletions Sync)"]
  end

  subgraph Node["apps/node + dsh-integration"]
    CFG["agent-configuration-service.ts\n(Structured error_code)"]
    NDEL["NodeAgentDeletions + Ledger\n(Pre-purge Rollback /\nOrphan Reconcile / Win EPERM)"]
    DSH["SessionDeletion\n(realpath cwd Match +\nSafe Pre-purge Rollback)"]
  end

  UI -->|"PATCH /config"| CTRL
  DEL_UI -->|"GET/POST /deletion"| IM_DEL
  CTRL -->|"agent.config.apply"| CFG
  CTRL -->|"agent.config.updated"| TOAST
  IM_DEL -->|"agent.deletion.apply"| NDEL
  REG -->|"known_deletion_agent_ids"| NDEL
  NDEL -->|"plan / purge / rollback"| DSH
```

**Before vs After**：
- **Before**：DSH 与 IM 分别对路径做原始字符串精确比对；删除任意阶段失败均永久锁死节点账本、DSH 围栏与 IM `agent_deletions`；节点配置拒单抛裸英文 `Error`；切引擎自动删 `plugin_management` 被 Toast 抢占标题；能力开关在等待态与冷缓存态锁死。
- **After**：路径比对统一走 `realpath` + 跨平台归一化；删除严格按 `purged`（是否已进入破坏性清理）划分两阶段——未动数据失败自动回滚节点/DSH/IM 阻断且免重启恢复，已动数据失败锁定为清理中断态只允许重试完成清理；节点启动/重连按 IM 已知删除集合自动对账孤儿围栏；配置失败全链路透传结构化 `error_code` + 人话文案 + 折叠诊断；Feature 开关支持等待态随时反拨与 last-write-wins 收敛。

## 关键决策

### 1. 路径等价判定统一使用 `realpath` 归一化（Windows 大小写不敏感 + 分隔符归一）

**结论**：在 DSH `SessionDeletion`（`history` / `plan` / `purge`）和 IM `control.ts`（`gateway_applied` 创建恢复）中，均不再使用裸 `===` 比较工作区路径；DSH 侧通过 `sameWorkspacePath(a, b)` 解析 `realpath`（目录不存在时回溯最近存在的祖先再拼接剩余段）并做跨平台归一化后比对；IM 侧在 `create` 恢复遇到路径差异时，结合归一化路径与在线节点 `readLiveConfig()` 实查确认目标 Agent 已归属同 `owner_id` / `node_id` / `display_name` 且实时路径一致，确认后直接安全落账并清除 `registration_seed` / `pending_create_operation_id`。

- **理由**：实测 `aliyun-ds-1214` 与 `doubao1` 均由连接目录迁移（及符号链接）引发字符串漂移，而底层物理目录或实时节点归属完全一致。
- **拒绝备选**：在目录迁移时手工写一次性全表字符串替换脚本——无法覆盖用户手工建立的符号链接、Windows 盘符大小写差异或跨历史版本升级。
- **风险与约束**：`sameWorkspacePath` 仅用于已通过 `agentId` + `revision` 身份核对的同归属会话比对，不放宽跨 Agent 归属检查；IM 侧核实要求 `owner_id`、`node_id` 严格匹配，防止误认领他人或异机 Agent。

### 2. 删除失败采用 `purged` 两阶段状态模型，未动数据自动回滚、半删禁止恢复

**结论**：在 `agent_deletions` 表与删除上报协议中引入 `purged: boolean`（数据库列 `purged INTEGER NOT NULL DEFAULT 0`，存量 `state IN ('deleting','deleted')` 及旧 `failed` 行保守迁移为 `purged=1` 以防把历史半删误判为完好），严格区分两阶段：
- **未动数据前失败（`purged = false`：`assertStopped` 或 `plan` 抛错）**：
  - 将 `localWorkHub.revokeAgent(agentId, 'deleted')` 从 `plan()` 移至 `purge()` 入口（规划阶段不吊销工作流访问）。
  - `NodeAgentDeletions.run()` 捕获错误且 `!receipt.runtimePurged && !inbox.isDeletedAgent(agentId)` 时，依次执行 DSH `agent.deletion.rollback(agentId, revision)`（仅未 purge 时移除 `owners` 表项）、`deletionLedger.remove(agentId)`，并向 IM 上报 `state: 'failed', purged: false, error_detail`。
  - IM 将 `agent_deletions` 记为 `state='failed', purged=0`：**该状态不阻断配置保存、启停、聊天、工作记录或通道操作**；一旦用户后续执行配置保存、启停或显式关闭横幅，IM 清理该非阻断失败行；用户点「重试删除」则重新校验 `eligibility` 并下发。
- **已进入破坏性清理后失败（`purged = true`：`purge` 开始后或 `inbox_deleted_agents` 已写入后失败）**：
  - 节点保留 `AgentDeletionLedger`（含 `runtimePurged: true`）与 DSH 围栏，上报 `state: 'failed', purged: true, error_detail`。
  - IM 与节点保持全链路阻断，前端横幅明确提示“删除清理中途受阻，助手已不可用”，**只提供「重试完成清理」按钮，不提供任何恢复使用入口**。
  - 在 `finalize()` 调用 `configuration.removeAgent()` 之前，幂等关闭节点侧仍可能持有的 Agent 私有目录句柄（`hostScheduler.purgeAgent`、`cliMainRuntime` `detachHome`、`handoffStore` 等），并将 Windows `renameWithRetry` 重试上限提高至 8 次（累计约 6.4s 退避），根治 `EPERM` 句柄残留。

- **理由**：直接呼应 `#10` 实测结论——只清 ledger 不清 `inbox_deleted_agents` / DSH purge 会制造 410 与 `main_session_conflict` 僵尸态；而 `plan` 失败时一字节未删，理应自动回滚不使助手变砖。
- **拒绝备选**：提供通用的“强制解除围栏”按钮给所有失败删除——会对半删态制造数据不一致灾难。

### 3. 节点注册 ACK 同步 `known_deletion_agent_ids`，自动对账旧版残留孤儿围栏

**结论**：IM 在 `node.register` ACK 中除现有 `agent_deletions`（需续跑的 `waiting_node`/`deleting` 意图）外，新增 `known_deletion_agent_ids: string[]`（该节点当前所有阻断态 `agent_deletions` 的 `agent_id`，即 `state != 'failed' OR purged = 1`）。节点启动/重连收到 ACK 后，扫描本地 `AgentDeletionLedger` 中未完成（`!complete`）记录及 DSH `owners` 残留：
- 若某 `agentId` 不在 `known_deletion_agent_ids` 中（孤儿围栏）：
  - 若 `!receipt.runtimePurged && !inbox.isDeletedAgent(agentId)`（未动数据）：**自动静默回滚**（移除 ledger + DSH `agent.deletion.rollback`），若该 Agent 在本地配置中存在则无需重启直接恢复运行态准入。
  - 若 `receipt.runtimePurged || inbox.isDeletedAgent(agentId)`（半删残留）：**绝不恢复**，向 IM 上报 `agent.deletion.orphan_incomplete`（含 `agent_id`、`operation_id`、`revision`、`error_detail`），IM 为该已存在 profile 补建/更新一条 `state='failed', purged=1` 的 `agent_deletions` 记录，使设置页立刻出现「删除清理中断 · 重试完成清理」横幅，引导用户一键收尾。

- **理由**：无需手工清库即可优雅接管旧版客户端已产生的两类孤儿现场（包含 `doubao1` 实测场景）。
- **拒绝备选**：启动时无条件删除所有未完成本地 ledger——会误把半删助手放回运行态。

### 4. 配置待确认安全范围直删：预检显式评估，确认安全即原子让位

**结论**：
- `GET /im/v1/agents/:agent_id/deletion` 的 `eligibility(profile)` 新增对 `agent_config_operations`（`status IN ('pending','gateway_applied','compensating')`）的检查：
  - 若存在未决配置操作且属于未完成创建种子（`profile.registration_seed === 1`）或无法完成 `agent.deletion.preview` 安全范围核验 → 返回 `eligible: false, reason: 'agent_configuration_pending_unsafe'`（前端前置展示人话提示，说明助手与文件未被删除，不进入确认框）。
  - 若已存在正常落库 profile 且节点在线、预览正常确认对象与工作区范围 → 返回 `eligible: true, has_pending_config: true`，删除弹窗额外提示“确认后将一并取消尚未确认的设置更改”，保留默认不勾选的专用工作区复选框。
- `POST /im/v1/agents/:agent_id/deletion` 在同一事务中，对满足安全条件的历史未决配置操作将其标为 `status='rejected', error_code='agent_deletion_requested'` 后再写入 `agent_deletions`，不再无条件抛出 `409 agent_configuration_pending`。

- **理由**：用户决定删除助手时不应被迫先修复配置，同时守住「无法确认安全范围前绝不盲删」的底线。

### 5. 全链路结构化错误码 + 主动作报错归因 + Feature 开关可反拨 Optimistic UI

**结论**：
- **结构化错误码**：
  - 节点 `agent-configuration-service.ts:251` 检查 `deletionLedger.read(candidate.agent_id)` / `inbox.isDeletedAgent(candidate.agent_id)` 时，抛出带 `error_code: 'agent_deletion_cleanup_incomplete'`（已动数据半删）或 `'agent_deletion_requested'`（删除进行中）的结构化错误；工作区/能力依赖校验统一保留 `error_code`。
  - IM `control.ts` 的 `safeRejections` 新增 `'agent_deletion_requested'`、`'agent_deletion_cleanup_incomplete'`，并在 `diffPendingConfigKeys` 中显式产出 `'main_runtime'`；当 `main_runtime` 切向外部引擎时，过滤掉附带移除的 `'feature:plugin_management'`，防止系统联动项污染 `changed_keys`。
- **主动作报错与 Toast 抑制（Web/Desktop + iOS）**：
  - Web 与 iOS 统一抽离配置错误人话映射（覆盖 `agent_deletion_requested`、`agent_deletion_cleanup_incomplete`、`agent_configuration_pending_unsafe`、`capability_in_use`、`invalid_capability_dependencies`、`capability_unavailable`、`unsupported_for_main_runtime`、`cli_runtime_unready`、`workspace_*` 等），附可展开「查看诊断信息」披露 `code + detail`；涉及删除阻断时提供直达删除横幅/重试清理的跳转操作。
  - `agent-config-toast-host.tsx` 按 `main_runtime > model > feature > tool > skill > profile` 优先级选取标题，且 `agent-config-toast-store.ts` 在用户停留于该 Agent 任意设置子页（`active?.agentId === item.agentId`）时抑制重复右上角失败浮层。
- **Feature 开关 Optimistic UI（Web/Desktop + iOS）**：
  - `agent-behavior-fields.tsx` 移除 `isItemWaiting` 对开关的 `disabled` 锁定；`use-agent-settings-state.ts` 在节点在线且已有已确认配置/能力快照时不再因存在 `pendingOperation` 或后台刷新而整片锁死能力开关（仅在明确离线、无权限或阻断性删除进行中时置灰）。
  - `agent-capability-queue-store.ts` 与 iOS `AgentCapabilityQueueStore.swift` 为每条入队项分配唯一 `itemId`：允许在同 `targetKey` 存在 `applying` / `waiting_idle` / `verifying` 时继续 `enqueue` 反向切换（合并为一条最新目标的 `queued` 项，不覆盖正在跟踪的在途项）；`projectOptimisticCapabilityConfig` 按顺序重放所有非错误项，因此视觉状态始终等于用户**最后一次点击**；当旧在途项晚到返回成功或 `reconcileFromServer` 收敛时，仅移除对应 `itemId`，绝不覆盖更新的 `queued` 项，随后立即触发下一次 `drain` 将最新选择提交至服务端。

## 接口与数据流

### 契约与 Schema 变更

1. **IM SQLite (`apps/im-server/src/schema.sql`)**：
   - `agent_deletions` 新增 `purged INTEGER NOT NULL DEFAULT 0`（含启动幂等 `ALTER TABLE` 迁移，历史 `state IN ('deleting','deleted','failed')` 行设 `purged = 1`）。
2. **共享契约 (`packages/product-contracts/`)**：
   - `AgentDeletionView`（`src/agent-deletion.ts` / `src/im-settings-http.ts`）：
     - 顶层新增可选 `has_pending_config?: boolean`；
     - `operation` 新增可选 `purged?: boolean`，`failure_stage` 扩展为 `'stop' | 'plan' | 'cleanup'`。
   - `agent.deletion.report`（`src/im-gateway-inputs.ts`）：新增可选 `purged?: boolean`、`failure_stage?: 'stop' | 'plan' | 'cleanup'`。
   - 新增网关上行 `agent.deletion.orphan_incomplete`（`src/im-gateway-inputs.ts` & `src/im-chat-frames.ts`）：`{ node_id, agent_id, operation_id, revision, error_detail? }`。
   - `node.register` ACK（`src/im-chat-frames.ts`）：新增可选 `known_deletion_agent_ids?: string[]`。
   - Runtime RPC（`src/runtime-control-rpc.ts`）：新增 `agent.deletion.rollback`（输入 `{ agentId, revision? }`，输出 `{ rolledBack: boolean }`）。
3. **跨端错误码集合（Node → IM → Web / iOS）**：
   - 新增稳定 `error_code`：`agent_deletion_requested`、`agent_deletion_cleanup_incomplete`、`agent_configuration_pending_unsafe`。
   - `changed_keys` 新增 `'main_runtime'`。

### 核心时序：两阶段删除与围栏回滚

```mermaid
sequenceDiagram
  participant User as Web / Desktop / iOS
  participant IM as apps/im-server
  participant Node as apps/node
  participant DSH as dsh-integration

  User->>IM: POST /agents/:id/deletion
  IM->>IM: 校验安全范围；若存在可安全让位 pending 配置则标记 rejected
  IM->>Node: agent.deletion.apply (op_id, revision)
  Node->>DSH: agent.deletion.plan (realpath cwd 归一化校验)
  alt plan 阶段失败（尚未动数据）
    Node->>DSH: agent.deletion.rollback (清除 owners 围栏)
    Node->>Node: deletionLedger.remove(agentId)
    Node->>IM: agent.deletion.report (failed, purged=false, stage=plan)
    IM->>IM: 记为非阻断 failed(purged=0)，聊天与配置照常可用
    IM-->>User: 展示失败原因 + 「重试删除」
  else plan 成功，进入 purge / finalize
    Node->>Node: localWorkHub.revokeAgent + 落盘 runtimePurged=true
    Node->>DSH: agent.deletion.purge
    Node->>Node: finalize (关闭句柄 + Windows renameWithRetry)
    alt purge/finalize 失败（如 EPERM）
      Node->>IM: agent.deletion.report (failed, purged=true, stage=cleanup)
      IM-->>User: 展示「清理受阻，助手不可用」+ 仅提供「重试完成清理」
    else 全部成功
      Node->>IM: agent.deletion.report (deleted, purged=true)
      IM-->>User: 已永久删除
    end
  end
```

### 核心时序：Feature 开关同步中反拨（Last-Write-Wins）

```mermaid
sequenceDiagram
  participant User as 用户
  participant Store as CapabilityQueueStore (Web & iOS)
  participant IM as IM / Node

  User->>Store: 点击开启「电脑操作」 (item#1: enabled=true)
  Store-->>User: 立刻切换为开启态
  Store->>IM: PATCH /config (v1 -> computer_use=true)
  IM-->>Store: 503 waiting_idle (op-1)
  Store-->>User: 保持开启 + 轻标「同步中/等待空闲」（开关不置灰）
  User->>Store: 不等返回，立刻再次点击关闭 (item#2: enabled=false, queued)
  Store-->>User: 立刻切换为关闭态（重放 item#1 -> item#2）
  IM-->>Store: WS committed op-1 (v2, computer_use=true 晚到)
  Store->>Store: 移除已结算的 item#1；serverBase 推进到 v2；保留 item#2 (queued)
  Store-->>User: 视觉仍保持关闭态（不跳回开）
  Store->>IM: 自动 drain 发送 PATCH /config (v2 -> computer_use=false)
  IM-->>Store: 200 OK (v3, computer_use=false)
  Store->>Store: 移除 item#2，收口完成
```

## 五端对齐矩阵

| 平台 | 处置方式 | 说明与验证投影 |
|---|---|---|
| `Web` | `native-sync` | 改造 `src/IM/frontend/src/features/settings/agents/` 下能力队列反拨、结构化错误归因与诊断折叠、Toast 主动作优先与自回显抑制、删除预检/两阶段失败横幅与待确认直删提示；覆盖 Vitest 组件/状态单测与真实浏览器交互验证（投影至 M3）。 |
| `Desktop (macOS)` | `shared` | 主窗口复刻 Web 前端资源，自动继承全部设置页、删除与 Optimistic UI 交互；Node 侧由 `Node (macOS / Windows / Linux)` 覆盖。 |
| `Desktop (Windows)` | `shared` | 主窗口复刻 Web 前端资源；Windows 路径大小写/符号链接归一化与 `EPERM` 句柄释放重试由 `Node (macOS / Windows / Linux)` 覆盖。 |
| `iOS` | `native-sync` | 同步改造 `src/IM/ios/NanoIM/Features/Agents/`（`AgentCapabilityQueueStore.swift`、`AgentConfigView.swift`、`AgentLifecycleView.swift`、`RuntimeVerification.swift`、`AgentModels.swift`），实现等待态开关可反拨与防回跳、结构化错误人话映射与诊断展开、待确认直删文案与两阶段删除失败收口，并补充 Swift 单元测试与生成契约同步（投影至 M3）。 |
| `Node (macOS / Windows / Linux)` | `native-sync` | 改造 `packages/dsh-integration/src/agent-deletion.ts` & `index.ts`、`apps/node/src/agent-deletion.ts`、`agent-lifecycle-host.ts`、`agent-configuration-service.ts`、`relay-session.ts`、`configuration.ts`、`platform-io.ts`，覆盖跨平台路径等价归一化、未动数据自动回滚、孤儿围栏自动对账、Windows `EPERM` 重试与结构化配置错误码（投影至 M1、M2）。 |

## 本次审查安排

| 审查编组 | 必须回答的问题 / 对应目标 | 能力与使用阶段 | 证据方法、范围与共享定位 |
|---|---|---|---|
| 组 1：代码、契约与跨端一致性审查 | M1–M3 实现是否完整兑现 `spec.md` 与 `design.md`、无围栏泄漏/误删风险、五端契约对称且无遗漏边界；同步核对最终 delta-spec | `change-code-review`（最终收口阶段） | 核对全量 diff、后端/Node/DSH/Web/iOS 自动化测试执行结果、`scripts/docs-check`、`scripts/check_platform_parity.py`、`test_client_contract_parity.py` 与 `test_runtime_dependency_contract.py` |
| 组 2：前端与跨组件用户旅程体验审查 | 真实 Web 界面下：待确认态收敛与直删、删除失败两阶段横幅、Feature 开关同步中反拨防回跳、切 CodeAgent 失败底栏人话归因与无错位插件弹窗是否真实可懂可用 | `frontend-experience-review` + `product-journey-review`（最终收口阶段） | 在隔离 worktree 环境下起真实前端/IM 栈或 Playwright 浏览器端到端跑通核心旅程，核对真实界面文案、展开诊断与交互态（同时保留测试与截图证据） |

**关键旅程录屏**: 本次在隔离前端验证中采集核心交互截图/过程证据用于前端体验审查，不强制额外交付 MP4 录屏——依据：改动聚焦于受控异常态（`waiting_idle` 并发反拨、删除围栏失败、`409` 拦截与引擎切换拒单）的表单反馈与状态收敛，确定性浏览器端到端测试与状态截图比长时录屏更能精确复现异步竞态与错位 Toast 消除。

## 契约层增量 (delta-spec)

- `docs/specs/im/agents-nodes.md`:
  - **MODIFIED** `Agent 配置中心可读可改，版本乐观锁，新运行配置由既有聊天下一轮新回复采用`：补充 `gateway_applied` 创建操作在目录迁移路径漂移时经实时核实自动收敛；补充独立能力开关在 `waiting_idle` / `verifying` 期间允许随时反拨并按最后一次选择生效、晚到旧回执不得回跳；补充配置拒单透传结构化错误码与主动作 `changed_keys`（切换外部引擎不将附带移除的 `plugin_management` 作为失败主语）。
  - **ADDED** `Agent 永久删除采用两阶段安全围栏与安全范围免修直删`：明确未决配置在确认对象与工作区安全范围后可直接删除（无法确认时前置阻断不吐 409）；未动数据前失败自动回滚围栏且免重启恢复；已进入破坏性清理失败禁止恢复仅引导重试完成清理；节点重连自动对账旧版残留孤儿围栏。
- `docs/specs/gateway/service-lifecycle.md`:
  - **ADDED** `节点删除身份校验容忍等价工作区路径并支持未清理回滚与孤儿围栏自愈`：明确 DSH 历史会话校验对 `cwd` 做 `realpath` 与跨平台大小写/分隔符归一化；未动数据失败自动回滚节点 ledger 与 DSH `owners` 围栏；重连基于 `known_deletion_agent_ids` 清理未动数据孤儿围栏或上报半删中断态；Windows 删除目录前释放 Agent 句柄并执行退避重试。
- `docs/specs/im/ios-client.md`:
  - **MODIFIED** 原生 Agent 设置与删除体验条款：同步等待态 Feature 开关可反拨与防回跳、结构化错误人话提示与诊断展开、以及待确认直删与两阶段删除失败提示。

## 风险与回退

- **风险 1（历史半删行误判为未动数据）**：若线上 `agent_deletions` 存在旧版 `state='failed'` 记录且当时已经历 `purge`，若迁移误置 `purged=0` 会把半删助手放回可聊天状态。
  - **缓解**：数据库迁移对所有已有 `state IN ('deleting','deleted','failed')` 行保守置 `purged=1`；只有新协议明确上报 `purged: false`（`plan`/`stop` 阶段未动数据）才记 `purged=0`。
- **风险 2（`realpath` 异常或断链符号链接）**：历史迁移后的符号链接若已失效（`ENOENT`），直接调用 `realpath` 会抛错。
  - **缓解**：实现 `canonicalizePathForMatch()`，目标不存在时逐级向上寻找最近存在祖先并 `realpath`，再拼回剩余规范化相对段，兼容断链与尚未重建目录。
- **风险 3（开关反拨队列竞态）**：旧 `PATCH` 返回 `200` 与新入队项并发修改 `itemsByAgent` 可能导致状态闪烁或重复发包。
  - **缓解**：每条队列项持唯一 `itemId`，`drain` 与 `reconcileFromServer` 按 `itemId` 精准移除已完成项，并在存在同 `targetKey` 更新 `queued` 项时不清空乐观投影，单测覆盖晚到成功回执、晚到失败回执、快速三连点击与跨页返回。
- **回退方案**：所有变更均向后兼容（`purged`、新错误码、新 ACK 字段均为可选字段或带默认值）；若需回退直接 revert 本 PR 即可，不破坏存量数据库可读性。

## 一次性部署迁移

无。原因：本次新增的 `agent_deletions.purged` 列随 IM 启动自动幂等迁移；旧版节点遗留的孤儿围栏与连接目录迁移导致的 `gateway_applied` 死锁均通过运行时自动对账与安全收敛自愈，不需要运维手工修改生产数据库或执行额外迁移脚本。

## Runbook for Reviewer

| 服务 | 停止命令 | 启动命令 | 健康检查 |
|---|---|---|---|
| 无常驻服务（测试与浏览器验证在隔离单测/Vitest/Playwright 进程内完成，如需完整隔离栈使用 `./scripts/e2e-down.sh` / `./scripts/e2e-up.sh`） | `./scripts/e2e-down.sh` | `./scripts/e2e-up.sh` | `curl -sf http://127.0.0.1:<e2e_port>/im/v1/health` |

**Review 驱动方式**：
1. 自动化测试与契约门禁：运行 Node/DSH/IM Vitest（含两阶段删除、realpath 路径等价、孤儿对账、`gateway_applied` 迁移恢复、结构化错误码与免修直删）、前端 Vitest（含开关同步中反拨防回跳、主动作报错归因、Toast 抑制、删除两阶段横幅）、Swift 测试与契约一致性脚本（`test_client_contract_parity.py`、`scripts/docs-check`、`scripts/check_platform_parity.py`）。
2. 真实浏览器前端体验验证：启动前端 Vite 开发服务或 Playwright 隔离页面走查助手设置页能力开关反拨、切引擎报错折叠诊断及删除两阶段状态交互，确认视觉排版与中文/英文文案清晰无误。

**验收前置**：无外部收费凭据或第三方账号依赖；本机已安装 Node 24、pnpm、Python 3 与 Xcode/Swift 工具链（iOS 单测在本机 macOS 直接执行）。

## Milestones

| ID | 标题 | 依赖 | 并行组 | 范围 | 退出标准 |
|---|---|---|---|---|---|
| `M1-deletion-fence-and-error-codes` | 删除路径等价、两阶段围栏恢复与结构化错误码 | 无 | A | `packages/product-contracts/src/`、`packages/dsh-integration/src/agent-deletion.ts` & `index.ts`、`apps/node/src/agent-deletion.ts` & `agent-lifecycle-host.ts` & `agent-configuration-service.ts` & `relay-session.ts` & `configuration.ts` & `platform-io.ts`、`apps/im-server/src/schema.sql` & `agent-deletion.ts` & `gateway-registration.ts` & `gateway.ts` 及跨模块删除查询 | **[reviewer]** 符号链接/大小写/分隔符等价工作区删除成功；未动数据失败自动回滚围栏且免重启恢复聊天与保存；已动数据失败锁定为清理中断仅可重试；孤儿围栏按数据完整性自动恢复或上报清理中断；删除围栏拦截返回结构化 `error_code`。<br>**[worker]** 契约生成产物同步无漂移；新增并跑通 DSH `cwd` 归一化、两阶段回滚/锁定、孤儿对账、Windows `EPERM` 重试与结构化错误码单测。 |
| `M2-pending-config-convergence-and-delete` | 配置待确认目录迁移自动收敛与安全范围免修直删 | `M1-deletion-fence-and-error-codes` | B | `apps/im-server/src/control.ts`、`apps/im-server/src/agent-deletion.ts`、`apps/im-server/tests/` | **[reviewer]** 旧创建 `gateway_applied` 在目录迁移路径变化后自动安全收敛恢复可编辑；存在未确认配置且安全范围可确认时可直接删除不报 409；安全范围不明时预检前置阻断并给出明确原因；切外部引擎的 `changed_keys` 以 `main_runtime` 为主且不混入附带移除的 `plugin_management`。<br>**[worker]** 新增并跑通目录迁移 `gateway_applied` 收敛、安全直删、不安全前置拦截、`changed_keys` 主动作排序及 IM 回归测试。 |
| `M3-optimistic-ui-and-multi-client-ux` | 全端 Feature 开关 Optimistic UI、主动作报错归因与 iOS 同步 | `M2-pending-config-convergence-and-delete` | C | `src/IM/frontend/src/features/settings/agents/`（队列、开关、状态 hook、详情页、报错映射、Toast、删除横幅/弹窗）及 `src/IM/ios/NanoIM/Features/Agents/` 与对应 Web/iOS 测试 | **[reviewer]** Web/Desktop 与 iOS 均实现：Feature 开关在 `waiting_idle`/`verifying` 态随时反拨按最后选择生效且晚到旧回执不回跳、慢响应标「同步中」不弹回、冷缓存/待确认不整片锁死、失败原位人话报错+恢复入口；切 CodeAgent 失败底栏按主动作说人话并可展开诊断，停留在当前页无重复/错位插件 Toast；待确认直删与两阶段删除失败提示清晰一致。<br>**[worker]** 跑通 Web 前端 Vitest 全量相关用例、真实浏览器走查、iOS Swift 编译/单测与 `check_platform_parity.py` / `test_client_contract_parity.py` / `docs-check`。 |
