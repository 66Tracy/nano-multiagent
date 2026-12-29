# Review — bugfix-1239-work-stop-race-and-task-card-poll

- Reviewed HEAD: `0220d2ee6f680fa45c25fb31fed5780617b8bdbe`
- Validated At: `0220d2ee6f680fa45c25fb31fed5780617b8bdbe`
- Base: `origin/develop`
- 整体结论: Approved

## 审查结果

| 检查项 | 判断 | 说明与证据 |
|---|---|---|
| R3-09 代码与根因自审（Work 停止状态隔离、序号防覆写与面板 key 隔离） | pass | `useWorkStopAction` 以 `(userId, agentId)` 绑定回执与单调 `seq`，`FrozenStopTargetSnapshot` 绑定 `agentId`，`AgentProfilePage` 补充 `key={activeAgent.agent_id!}`，`TurnStop` 增加卸载与序号保护。 |
| R3-10 代码与根因自审（离屏不可用任务卡停止 3 秒轮询） | pass | `useTaskCardNodes` 的 `enabled` 在 `nearby === false` 时仅对已知非终态状态（`status && status !== "done" && status !== "closed"`）保持 `active`，`null`/`undefined`/`done`/`closed` 离屏即静默，滚回视口立即恢复。 |
| Frontend TypeScript 与 Vitest 回归套件 | pass | `npx tsc -b --noEmit` 0 错误；7 个前端测试套件共 98 条用例全部通过（`work-stop-race-and-task-card-poll.test.tsx` 4/4、`agent-work-controls.test.tsx` 4/4、`agent-profile-page.test.tsx` 10/10、`agent-work-panel.test.tsx` 63/63、`sidebar-agent-work.test.tsx` 9/9、`message-task-cards.test.tsx` 4/4、`people-directory-page.test.tsx` 4/4）。 |
| 仓库治理、体积与多端门禁 | pass | `check_source_size.py`、`check_change_unit_archived.py`、`check_platform_parity.py` 与 `test_test_naming_and_size_contract.py`（新增单测 325 行 <= 400 行）全部通过。 |

## 多端旅程保留说明

| 场景/端 | 判断 | 测试 | 理由 |
|---|---|---|---|
| people/iOS | retained | src/IM/ios/UITests/LocalFirstLaunchUITests.swift | 仅在 Web 侧为 AgentWorkPanel 补充 key={activeAgent.agent_id} 隔离跨助手切换状态，iOS 原生单栏助手主页不复用该 React 面板且已有 UITest 覆盖 |

## 流程收口

- 总评: Approved
- 开放问题: 无
- 归档状态: 已归档至 `docs/changes/archive/bugfix-1239-work-stop-race-and-task-card-poll/`
