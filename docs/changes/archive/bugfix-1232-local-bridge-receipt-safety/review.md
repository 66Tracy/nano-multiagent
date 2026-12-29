# Code Review: `bugfix-1232-local-bridge-receipt-safety`

- **Change Unit**: `bugfix-1232-local-bridge-receipt-safety` (Bugfix lite)
- **Base Ref**: `origin/develop` (`4b4e800b07fefec67fcce6610f487b73691f0cac`)
- **Reviewed HEAD**: `17f179fff66a60d94ac2f9971d294c53dc6ea0b6`
- **Validated At**: `17f179fff66a60d94ac2f9971d294c53dc6ea0b6`
- **Spec Delta**: `no spec delta`
- **Overall Verdict**: `Approved`

## 审查结果

| 维度 | 审查者 | 判断 | 关键结论 |
|---|---|---|---|
| Desktop Rust 本地桥接回执安全（`local_bridge.rs` / `node_lifecycle.rs` / `node_admin.rs`） | Delivery Engineer | pass | 明确区分 `LocalBridgeCallOutcome::Unreachable`（仅连接前失败或本地参数校验失败）与 `ReceiptLost`（连接后写 I/O 错误、EOF、读错误、JSON/ID/Schema 异常）；`handle_local_config` 在 `ReceiptLost` 时先做只读 `local.inspect` 回读收敛（匹配则 `200 OK` + `restarted: false`，否则 fail-closed `503 runtime_settings_bridge_receipt_lost`），绝不误回退 CLI 重启；ACP upsert/delete 在 `ReceiptLost` 时 fail-closed `503 acp_worker_bridge_receipt_lost`，真正 `Unreachable` 保留既有 CLI 回退。 |
| Node TS 桥接客户端与回读收敛（`local-admin-bridge.ts` / `local-admin.ts` / `solo-bridge.ts`） | Delivery Engineer | pass | 拆出独立模块 `local-admin-bridge.ts`（`local-admin.ts` 从 1814 降至 1327 行，`solo-bridge.ts` 从 1768 降至 1746 行，未增长存量超限文件）；`sendBridgeRpcFrame` 跟踪 `writeStarted`，仅连接前失败返回 `unreachable`，写后断链/解析异常返回 `receipt_lost`；`updateLocalNodeConfig`、`applyTeamWorkerRuntimesViaBridge`、`deleteLocalNodeAcpWorker` 与 `upsertLocalNodeAcpWorker` 均防止 `receipt_lost` 误回退 `409 active_tasks_running`、重复写盘或无谓重启。 |
| 回归测试与门禁（`local_bridge_receipt_safety.rs` / `local-bridge-receipt-safety.test.ts`） | Delivery Engineer | pass | 新增 Rust 单测文件（392 行 <= 400）与 Node 单测文件（392 行 <= 400）完整覆盖 R3-01 场景：Cargo `local_bridge` 7/7 通过，Vitest 4 个测试文件 26 passed（1 skipped）+ `local-bridge-inspect.test.ts` 3/3 通过，`check_source_size.py` 0 阻断，`check_change_unit_archived.py` 与 `check_platform_parity.py` 均通过。 |
| 契约与平台影响 | Delivery Engineer | pass | 仅修正 Desktop Host 与 `@nano/node` 本地 IPC 客户端对断链/丢回执的分类与保护逻辑，不改动共享 wire schema、IM 服务端或跨端 UI 契约，公开导出保持向后兼容。 |

## Findings

无阻断或未关闭发现项。

## 流程收口

- **归档路径**: `docs/changes/archive/bugfix-1232-local-bridge-receipt-safety/`
- **总评**: `Approved`
- **开放问题**: 无
