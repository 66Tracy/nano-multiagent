# feat-1201: 自定义 ACP 引擎保存前实时探测与无损编辑 — 技术设计

## 整体思路

统一收口节点端两条自定义 ACP 引擎保存写路径（运行中守护进程 `worker-catalog-service.ts::applyNodeAcpWorkerUpsert` 与离线直写 `local-admin.ts::upsertLocalNodeAcpWorker`），在真正落盘 `config.yaml` 与 `acp-worker-secrets.json` 之前，按以下决策树执行**无副作用前置校验与探测**：

1. **输入合法性前置校验**：调用 `normalizeCustomAcpWorkerUpsert(runtimeId, input)`，非法配置直接抛出 `invalid_acp_worker`（422），不写盘。
2. **草稿保存（`skip_probe === true`）**：保持既有契约（禁止 `enable: true`），直接落盘并调用 `recordDraftProbe()`。
3. **仅改名判定（`isDisplayNameOnlyAcpEdit`）**：
   - 条件：目标 `runtimeId` 已存在于 `configuration.configuredAcpWorkers()`，且 `body.command === existing.command`、`args` 逐项一致、`(body.mode ?? undefined) === (existing.mode ?? undefined)`、`!(body.env_updates && body.env_updates.length > 0)`，且并非把一个当前未启用引擎新切为启用（`!(body.enable === true && !currentlyEnabled)`）。
   - 动作：跳过实时连接探测，直接调用 `configuration.upsertAcpWorker()` 更新显示名，并在 `WorkerModelCatalogManager` 上直接刷新快照与已有缓存展示名（不拉起外部进程）。
4. **先探后写（新建非草稿 / 修改连接启动参数 / 新启用已禁用引擎）**：
   - 落盘前调用 `probeAcpWorkerDraft()`（利用内存中的 `existingLaunches` 合并增量 `env_updates`，零副作用、不修改 `config.yaml` / `acp-worker-secrets.json` / 缓存文件）；
   - 若 `!probe.available`：直接抛出 `{ error_code: 'acp_worker_probe_failed', message: probe.detail }`，**绝不落盘、不污染原配置与密文**；
   - 若 `probe.available === true`：执行 `configuration.upsertAcpWorker()` 原子落盘，随后调用新增的 `WorkerModelCatalogManager.recordVerifiedProbe(runtimeId, launchConfig, probe)` 直接写入本次已通过的脱敏探测结果与配置指纹（避免保存时重复拉起第二次 ACP 进程），并扇出所有活跃分区与 IM。

## 关键决策与接口细节

1. **共享前置判定与探测编排（`apps/node/src/worker-models.ts`）**
   - 新增纯判定函数 `isDisplayNameOnlyAcpEdit(existing, currentlyEnabled, body)`，供在线 `worker-catalog-service.ts` 与离线 `local-admin.ts` 复用，避免两条路径出现行为漂移。
   - `WorkerModelCatalogManager` 新增 `recordVerifiedProbe(runtime, launch, probe)`：校验并落盘 `CachedWorkerModelEntry`（含 `resolved_path`、`default_model`、`models`、`available_modes`、`default_mode`、`checked_at`、`config_fingerprint`、`probe_outcome`、`probe_detail`），标记 `fresh`、清除 `failed` 并返回最新 `snapshot()`。
   - `WorkerModelCatalogManager` 新增 `syncDisplayNameOnly()`（或复用 `snapshot()`）：在仅改名后立即返回包含新 `display_name` 的目录快照而不重新探测。
   - **安全与边界核对**：
     - 离线直写路径（`upsertLocalNodeAcpWorker`）同样遵循先探后写与仅改名跳过探测，并透传 `input.proberDeps` 以便确定性单测；
     - 在线与离线保存都使用 `probeAcpWorkerDraft` 内置的全量脱敏逻辑（合并既有密文 + `env_updates` + 私有 `PATH`），失败错误消息 `probe.detail` 已完成脱敏，不泄露任何密钥；
     - 若用户在编辑时把已存在的启用引擎切为禁用（`enable: false` 且启动参数未变），同样不因外部离线阻塞禁用（归入无需探活分支）；仅在**新建非草稿**、**改动启动/连接参数（`command`/`args`/`mode`/`env_updates`）**或**将已禁用引擎切为启用**时要求先探后写。

2. **统一 `422 acp_worker_probe_failed` HTTP 状态映射**
   - `apps/node/src/local-admin.ts::mapAcpBridgeErrorStatus(code)`：将 `acp_worker_probe_failed` 映射为 `422`（此前落入 `500`）。
   - `apps/im-server/src/node-control-helpers.ts::upsertNodeAcpWorker`：将 `code === 'acp_worker_probe_failed'` 映射为 `422`（此前落入 `502`），保留脱敏 `message` 直达前端与 PA 调用方。

3. **前端无损保存与仅改名顺滑关闭（`src/IM/frontend/src/features/settings/nodes/custom-acp-worker-modal.tsx`）**
   - 保存提交时：
     - `isDisplayNameOnlyEdit`：编辑态下 `command`、`args`、`mode` 均与 `editingItem.acp` 一致且 `!envHasChanges`；若保存成功则直接关闭弹窗（即使该引擎当前为离线/草稿状态 `available === false`）。
     - 当后端因先探后写失败抛出 `422 acp_worker_probe_failed`：父组件（`NodeRuntimeSettingsSection`、`DesktopLocalNodeDetailSections`、`OnboardingPage`）既有的 `catch` / `onError` 路径会把 `errorMessage` 传入弹窗且不调用 `onClose()`，弹窗保留所有表单输入并展示准确失败原因；
     - 同步优化旧的回退兜底文案（不再在探测失败时误报「引擎配置已保存」）；当用户在编辑态修改字段时清除旧的 `saveFailureDetail`，在新建 Step 2 若保存时探测失败也允许用户一键返回 Step 1 修改连接或显式存为草稿。

4. **兼容既有调用方核对**
   - `apps/im-server/src/personal-node-management.ts`（PA `upsert_acp_worker`）：复用 `upsertNodeAcpWorker`，自动获得先探后写防污染保护且保持禁止 `skip_probe` 的安全规则。
   - `apps/node/src/solo-bridge.ts::prepareSoloAgentClone`：仅在克隆携带自定义 ACP 引擎的 Solo 助手时调用 `upsertLocalNodeAcpWorker`；若源引擎在同机本就可用则先探通过并复用结果，不会引入二次探测开销。
   - `apps/node/src/configuration.ts::upsertAcpWorker` 本身仍是底层的纯原子写盘原语（无变化，保留既有单测与隔离职责）。

## 五端对齐矩阵

| 端 | 处置状态 | 说明 |
|---|---|---|
| `Web` | `native-sync` | 更新 `src/IM/frontend/src/features/settings/nodes/custom-acp-worker-modal.tsx` 与前端单测 `custom-acp-worker.test.tsx`，处理 422 探测失败留页保表单与仅改名顺滑关闭 |
| `Desktop (macOS)` | `shared` | 共享同一套 Web 前端 `CustomAcpWorkerModal`（`desktop-local-node-detail-sections.tsx`）与 Node 本地管理面（`local-admin.ts` / `worker-catalog-service.ts`），无需修改 `apps/desktop/` 壳代码 |
| `Desktop (Windows)` | `shared` | 共享同一套 Web 前端 `CustomAcpWorkerModal` 与 Node 本地管理面，无需修改 `apps/desktop/` 壳代码 |
| `iOS` | `platform-exempt` | iOS 客户端不提供本机节点管理与自定义 ACP 引擎配置弹窗 |
| `Node (macOS / Windows / Linux)` | `native-sync` | 更新 `apps/node/src/worker-models.ts`、`apps/node/src/worker-catalog-service.ts`、`apps/node/src/local-admin.ts` 与 `apps/im-server/src/node-control-helpers.ts`，实现先探后写、复用已验探测结果与仅改名跳过探测 |

## 契约层增量 (delta-spec)

- `docs/specs/gateway/agent-capabilities.md`（锚点：`### Requirement: 节点支持在线与本地管理自定义 ACP v1 执行引擎、密文隔离与零 Token 探测`）：
  - **MODIFIED `#### Scenario: 在线新增或编辑本地自定义 ACP 引擎、密文隔离并免重启生效`**：补充明确保存前实时探测原子性保证——非草稿保存（新建启用、改动 `command`/`args`/`mode`/环境变量或新启用已禁用引擎）时，节点先在内存合并密文执行零 Token 实时探测，**探测不通过直接返回 `422 acp_worker_probe_failed` 与脱敏详情，绝不覆写既有 `config.yaml`/密文或新增不可用条目**；探测通过后原子落盘并复用本次探测结果刷新缓存；编辑已有引擎若仅修改 `display_name`（或仅禁用且未改启动参数）则跳过实时探测直接生效。保留既有 `skip_probe: true` 草稿暂存规则与密文隔离边界不变。

## 本次审查安排

| 审查编组 | 必须回答的问题 / 对应目标 | 能力与使用阶段 | 证据方法、范围与共享定位 |
|---|---|---|---|
| 编组 1：先探后写原子性、错误码映射与弹窗交互审查 | 1. 在线（`worker-catalog-service.ts`）与离线（`local-admin.ts`）两条保存路径是否在探测失败时零修改 `config.yaml`、`acp-worker-secrets.json` 与模型缓存，并返回 `422 acp_worker_probe_failed` + 脱敏详情；<br>2. 探测通过时 `recordVerifiedProbe` 是否准确写入指纹、模型、模式并避免重复拉起二次探测；<br>3. 仅修改 `display_name` 是否跳过探活直接生效且前端弹窗正常关闭；<br>4. `CustomAcpWorkerModal` 在新建与编辑保存探测失败时是否保持打开、保留全部表单内容、显示准确失败原因且不误报「已保存」。 | `change-code-review`（Gate 4） | 核查完整 git diff、`docs/specs/gateway/agent-capabilities.md` 归并结果、Node/IM Vitest（含真实子进程探测失败不写盘断言与在线/离线双路径测试）与前端 React Testing Library 完整交互单测。 |

**关键旅程录屏**: 不录。依据：本 unit 聚焦自定义 ACP 引擎保存前校验事务性与既有弹窗的报错留页/仅改名关闭行为修复，不新增页面布局或视觉流变更，交互契约由前端 React Testing Library 组件测试与 Node/IM 端到端单测覆盖。

## 风险与回退

- **风险 1**：既有测试如果依赖 `upsertLocalNodeAcpWorker` / `applyNodeAcpWorkerUpsert` 在不可用命令下也能落盘，需要核对并区分草稿测试（`skip_probe: true`）与失败拒写测试。
- **回退**：改动集中在 Node 保存编排、IM 错误码映射和弹窗提交处理，无持久化格式变更，可整包安全回退。

## 一次性部署迁移

无。

## Runbook for Reviewer

- 后端验证：`pnpm exec vitest run apps/node/tests/custom-acp-workers.test.ts apps/im-server/tests/node-runtime-settings.test.ts apps/im-server/tests/personal-node-management.test.ts`
- 前端验证：`pnpm --dir src/IM/frontend exec vitest run src/features/settings/nodes/custom-acp-worker.test.tsx`

## Milestones

| ID | 标题 | 依赖 | 并行组 | 范围 | 退出标准 |
|---|---|---|---|---|---|
| `M1` | 自定义 ACP 引擎先探后写、仅改名免探与无损保存弹窗 | — | A | `apps/node/src/worker-models.ts`、`apps/node/src/worker-catalog-service.ts`、`apps/node/src/local-admin.ts`、`apps/im-server/src/node-control-helpers.ts`、`src/IM/frontend/src/features/settings/nodes/custom-acp-worker-modal.tsx`、`apps/node/tests/custom-acp-workers.test.ts`、`apps/im-server/tests/node-runtime-settings.test.ts`、`src/IM/frontend/src/features/settings/nodes/custom-acp-worker.test.tsx`、`docs/specs/gateway/agent-capabilities.md` | `[reviewer]` 1) 编辑已有可用引擎改错参数保存探测失败返回 `422 acp_worker_probe_failed`，原 `config.yaml`/密文/缓存完好无损、弹窗留页保表单；2) 新建非草稿保存探测失败不写盘不留脏条目，草稿路径仍可用；3) 探测通过后原子落盘且仅探测一次；4) 仅改 `display_name` 跳过探测直接生效并关闭弹窗；`[worker]` 相关 Node/IM/Frontend Vitest、typecheck、`docs-check`、`check_platform_parity.py`、`contract-inventory` 全绿且独立审查 `Approved` |
