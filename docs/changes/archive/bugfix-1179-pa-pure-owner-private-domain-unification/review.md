# bugfix-1179: Review

## 范围与版本

- 本次问题与需求/设计位置：[fix.md](fix.md)、[docs/specs/gateway/personal-agent.md](../../../specs/gateway/personal-agent.md)
- 实际 `executed_base` / `validated_at`：`3dbb2bb09fba971a0163576e54f7ad631888a597` / `75ae0e302438199ef643275ec1f692b352854518`
- 最终 `effective_base` / `effective_through` 与保留依据：`3dbb2bb09fba971a0163576e54f7ad631888a597` / 当前交付提交（归档提交与后续单测拆分提交仅调整文档归档路径，并将新增单测按行为拆分为 `pa-pure-owner-private-fixture.ts`、`pa-pure-owner-private-matrix.test.ts` 与 `pa-pure-owner-private-messages-and-toctou.test.ts` 以满足 400 行单测软上限，未修改任何产品代码或断言语义，原独立审查结论 `Approved` 完全有效）
- 整体结论：`Approved`

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| Q1：`PersonalActions` 目的地分类是否收敛到单一权威真源（`classifyDestination` / `pureOwnerPrivateDestination`）且跨调用方无遗漏分叉 | `change-code-review` + `potato-engineering`，独立审查者（subagent `5a080858-816c-4aee-93c0-93a30e682ce5`），full | pass | `apps/im-server/src/personal-actions.ts` 通过 `PersonalDestinationDomain` + `classifyDestination` 统一 `prepare` / `preparePureOwnerPrivate` / `prepareChecked`，`attachments()` 统一委托 `pureOwnerPrivateDestination`，`resolveTaskDestination` 统一任务目标与写范围检查，`assertProposalShape` 拒绝 `task+transport`（422）；追踪 `personal-agent.ts`、`collaboration.ts`、`credential-requests.ts`、`gateway-task-commands.ts`、`personal-assistant.ts` 无遗漏分叉。 |
| Q2：五项核心不变量（`gateway-task-commands` fail-closed、Web 主人私聊契约、外部影子无 `transport` 不静默本地提交、事务内 TOCTOU 重验与幂等/409、跨圈强制独立审核）是否全部成立 | `change-code-review` + `potato-engineering`，独立审查者（subagent `5a080858-816c-4aee-93c0-93a30e682ce5`），full | pass | 核对 `gateway-task-commands.ts:122-133` 未放松、`personal-actions.ts:298,504,519-529,544,558-567,587` 及对应事务重验与幂等冲突路径；独立在 `75ae0e302` 运行 7 个相关 Vitest 套件（94/94 passed）与 `pnpm typecheck`（exit 0）。 |
| Q3：二维矩阵测试与 `PersonalAssistant.task()` 短路测试是否形成有效防回归护栏且已接入 CI | `potato-engineering` + `change-code-review`，独立审查者（subagent `5a080858-816c-4aee-93c0-93a30e682ce5`），full | pass | `apps/im-server/tests/pa-pure-owner-private-matrix.test.ts`（5/5 passed）与 `packages/personal-assistant/tests/personal-assistant.test.ts`（34/34 passed）覆盖真实 SQLite + `TaskGraphService` + `PersonalActions` + `PersonalAssistant.task()` 的反例与合法对照；核实 `vitest.config.ts:4` 与 `.github/workflows/ci.yml:301-304` 自动收集并执行。 |

## Findings 与关闭

无存活 findings。

（非阻塞边界说明：1. `personal-actions.ts:509-534` 中 `previous` 查询位于 `await prepareWaits` 之前，为 `feat-803` 既有模式，极端并发重复 `request_key` 时由 SQLite `UNIQUE(binding_id, request_key)` 兜底回滚防止双写；2. 未执行线上飞书/微信真实通道回放，由 IM 服务端 SQLite + Gateway + PA 契约层验证覆盖。）

## 流程收口

- 重要目标和关键设计覆盖：已完整覆盖 `fix.md` 现象、根因与五项核心不变量，恢复并对齐 `feat-803` Key Decision #4 与 `docs/specs/gateway/personal-agent.md` 契约。
- 开放问题 / pending / inconclusive：无
- 最终 delta 校对（适用时）：no spec delta（现行 `docs/specs/gateway/personal-agent.md` 已明确定义纯主人私有域免审与跨圈强制审核）
- 版本变化后保留 / 补验的判断与依据：归档提交仅增加 `review.md` 与归档目录迁移，未改动受审代码/测试，沿用 `75ae0e302438199ef643275ec1f692b352854518` 独立审查结论（`Approved`）。
- 关键旅程录屏（适用时）：不适用 — 纯服务端 IM 鉴权与披露闸门逻辑收口，无前端 UI 或用户交互画面变更。
- 测试资源回收结果 / 例外保留项、owner 与回收触发（适用时）：本轮未启动隔离常驻服务，所有单测临时目录均在 `finally` 块自动清理；开发 worktree `.worktrees/bugfix-1179-pa-pure-owner-private-domain-unification` 按规则保留至 PR 合入后清理。
- 交付范围与剩余事项：推送 `unit/bugfix-1179-pa-pure-owner-private-domain-unification` 并在 GitHub 创建指向 `develop` 的 PR，等待 CI 必需检查；不自动 merge，不触碰生产环境。
