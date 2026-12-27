# feat-1203: 桌面端停止后台节点失败分流与无卡死交互 — 技术设计

## 整体思路

从底向上闭合 **Node 强停兜底 → Desktop Rust 结构化停止结果分流 → Desktop HTTP 可选契约扩展 → 团队切换器 UI 无卡死交互** 四层：

1. **Node 层兜底进程树回收（`apps/node/src/lifecycle.ts`）**：
   - `manageGateway(configPath, config, "stop")` 在 POSIX 优雅 `SIGTERM` 超时后、强杀兜底阶段，先对已核验 `processBirth` 的 `state.pid` 调用 `terminateRuntimeTree(state.pid)`（与 `stopForDesktopExit` 一致），再按需补发 `SIGKILL`，确保自管节点的 DSH/CLI 子进程树不会残留拖住停机。
2. **Desktop Rust 结构化停止结果（`apps/desktop/src/local_node.rs`、`apps/desktop/src/host_server/node_lifecycle.rs`）**：
   - 将 `stop_managed_node_for_storage_key()` 返回值从 `bool` 升级为结构化枚举 `StopManagedNodeOutcome`：
     - `Stopped`：无 `.desktop-active.json`、`not_bound`，或 `res.ok && res.body["running"] != Some(true)`；
     - `ForeignOwner { message }`：`!res.ok && code == "foreign_owner"`；
     - `ConfigMismatch { message, config_path }`：`!res.ok && code == "gateway_config_mismatch"`；
     - `Failed { status, code, message }`：其他 `!res.ok`、命令执行失败/超时、bundle 缺失，或 `res.ok` 但 `running == true`。
   - **修正身份优先顺序**：`owner_id` 优先取调用方已登录会话 `session_owner_hint`（非空时），仅当工作区已登出（`session_owner_hint` 为 `None`）时回退 `parse_node_owner_id_from_config(&cfg_raw)`，确保同机换号登录后能准确触发 `foreign_owner` 保护而非冒用磁盘配置账号停掉别人的节点。
   - `stop_managed_node_for_storage_key_async()` 与 `stop_solo_node_only()` 返回 `StopManagedNodeOutcome`（`spawn_blocking` join 失败亦映射为 `Failed`）。
3. **Desktop 宿主分流处置（`apps/desktop/src/host_server/workspaces.rs`、`server_switch.rs`）**：
   - **`action == "update"`（后台团队关 `keep_alive_in_background: Some(false)`）**：
     - 先记录 `prev_keep_alive`，写入 `false` 防 supervisor 竞态重拉，然后执行停止：
     - 若返回 `Stopped`：对 Solo 继续停 Solo IM & `disable_tailscale_serve_for_solo`，返回 `200` 快照；
     - 若返回 `ForeignOwner` / `ConfigMismatch` / `Failed`：**回滚 `keep_alive_in_background = prev_keep_alive` 并落盘 `host_config.json`**，不删 `.desktop-active.json`，按对应状态码（`403` / `409` / `500`）返回结构化 JSON 错误 `{ "code": ..., "detail": ... }`。
   - **`action == "remove"`（移除非当前远端团队，支持可选 `force: Option<bool>`）**：
     - 先记录 `prev_keep_alive` 并临时置 `false` 防 supervisor 竞态重拉；
     - `force == Some(true)`：不执行停止（保留 `.desktop-active.json` 不删），直接清理当前用户的会话/历史/侧栏/updater 与 `saved_workspaces`，返回 `200` 快照并附 `notice: Some("已从列表移除；残留的后台节点进程未被关闭，请手动处理")`；
     - `force != Some(true)`：调用 `stop_managed_node_for_storage_key_async()`：
       - `Stopped`：删除 `.desktop-active.json`，正常清理全部状态并返回 `200` 快照（`notice: None`）；
       - `ForeignOwner`：**绝不删除 `.desktop-active.json`**，正常清理当前用户会话/历史/侧栏/updater 与 `saved_workspaces`，返回 `200` 快照并附 `notice: Some("已从列表移除；未停止其他账号管理的本机节点")`；
       - `ConfigMismatch`：**绝不删除 `.desktop-active.json`**，正常清理当前用户会话/历史/侧栏/updater 与 `saved_workspaces`，返回 `200` 快照并附 `notice: Some("已从列表移除；未关闭独立运行的外部节点")`；
       - `Failed { status, code, message }`：**回滚 `keep_alive_in_background = prev_keep_alive`**、**绝不删除 `.desktop-active.json` 或移除团队**，返回 `409`（`{ "code": "workspace_node_stop_failed", "detail": "...", "can_force_remove": true }`）。
   - **`server_switch.rs`**：切走非保活团队时，若停止结果非 `Stopped`，写入 `append_host_log(WARN)` 留痕而不吞错、不删 `.desktop-active.json`。
4. **向后兼容契约与前端交互（`desktop-http.ts`、`generated_desktop_http.rs`、`desktop-workspace-switch-dialog.tsx`）**：
   - `packages/product-contracts/src/desktop-http.ts`：
     - `DesktopManageWorkspaceInput` 的 `remove` 分支新增可选 `force?: boolean`；
     - `desktopWorkspacesSnapshot` 新增可选 `notice: z.string().nullable().optional()`；
     - 运行 `pnpm exec tsx scripts/generate-desktop-http.ts --ack-shell-protocol` 同步 `apps/desktop/src/generated_desktop_http.rs` 与协议快照（纯向后兼容可选字段新增）。
   - `src/IM/frontend/src/desktop/desktop-workspace-switch-dialog.tsx`：
     - 关「后台保持节点在线」失败时，后端已回滚状态并返错，前端保留开关为「开启」并显示错误提示（可直接重点重试）；
     - 点「确认移除」若返回 `workspace_node_stop_failed`（`can_force_remove: true`）：留在移除确认页，展示具体原因、主按钮变为「重试」，并展示次要按钮「仍要从列表移除」（附说明「残留后台进程不会被关闭，需手动处理」），点击后以 `force: true` 移除；
     - 移除成功且返回 `next.notice` 时，在切换器列表顶部展示清晰温和提示条（`role="status"`），用户切换或关闭时自动清除。

## 五端对齐矩阵

| 端 | 处置状态 | 说明 |
|---|---|---|
| `Web` | `platform-exempt` | 多团队切换器与本机后台节点停止流程为 Desktop 宿主专属能力（`desktop-workspace-switch-dialog.tsx` 仅在 Desktop 壳内挂载），纯浏览器 Web 端无此界面 |
| `Desktop (macOS)` | `native-sync` | 更新 `apps/desktop/src/local_node.rs`、`host_server/{node_lifecycle,workspaces,server_switch}.rs`、`generated_desktop_http.rs` 及 `desktop-workspace-switch-dialog.tsx` |
| `Desktop (Windows)` | `native-sync` | 共享同一 Rust Desktop 宿主代码（`apps/desktop/src/*`）与前端组件 `desktop-workspace-switch-dialog.tsx`，同步覆盖 Windows 桌面端 |
| `iOS` | `platform-exempt` | iOS 客户端不托管本地节点，无多团队本机后台保活与节点停止流程 |
| `Node (macOS / Windows / Linux)` | `native-sync` | 更新 `apps/node/src/lifecycle.ts` POSIX 强停进程树回收及 `packages/product-contracts/src/desktop-http.ts` 可选字段 |

## 契约层增量 (delta-spec)

- `docs/specs/im/desktop-client.md`（锚点：`#### Scenario: 在本机托管团队与多个已保存远端团队之间自由切换并并发保持后台节点在线`）：
  - **MODIFIED**：补充停止受管节点的结构化结果处理与归属分流——宿主必须核验 `local-admin stop` 的结构化成功态与非运行态，绝不将 `403 foreign_owner`、`409 gateway_config_mismatch` 或停机失败误当成功并删除 `.desktop-active.json`；关闭后台保活若停止失败（含他人/外部节点）须回滚开关并明确报错；移除非当前远端团队时，他人/外部节点保留对方 `.desktop-active.json` 不停止进程并放行移除快捷入口附温和提示，自管节点极端停不掉时默认拦住并提供「重试」与次要「仍要从列表移除（`force: true`）」逃生口。

## 本次审查安排

| 审查编组 | 必须回答的问题 / 对应目标 | 能力与使用阶段 | 证据方法、范围与共享定位 |
|---|---|---|---|
| 编组 1：Rust 宿主分流、协议兼容与团队切换器交互审查 | 1. `stop_managed_node_for_storage_key` 是否准确区分 `Stopped` / `ForeignOwner` / `ConfigMismatch` / `Failed`、优先使用 `session_owner_hint` 且绝不误删他人/外部 `.desktop-active.json`；<br>2. `workspaces.rs` 在 `update (keep_alive=false)` 失败时是否回滚 `host_config.json`，在 `remove` 遇到 `ForeignOwner`/`ConfigMismatch` 时是否保留 `.desktop-active.json` 并放行附 `notice`，遇到 `Failed` 时是否回滚并返回 `can_force_remove: true` 且 `force: true` 正常移除；<br>3. `desktop-http.ts` / `generated_desktop_http.rs` 纯增量可选字段是否通过 `contract-inventory` 与不可变协议兼容检查；<br>4. `desktop-workspace-switch-dialog.tsx` 对失败回弹、重试、「仍要从列表移除」与 `notice` 提示是否闭合且文案清晰。 | `change-code-review` + `product-journey-review`（Gate 4） | 核查完整 git diff、Rust `cargo test`（在 `local_node/tests.rs` 与 `host_server/tests/workspace_switch.rs` 覆盖全部 4 种停止结果、`foreign_owner`、`gateway_config_mismatch`、强移 `force: true` 与回滚断言）、前端 Vitest (`desktop-multiworkspace-switcher.test.tsx`)、Node 测试及 `contract-inventory --check` + `generate-desktop-http.ts --check`。 |

**关键旅程录屏**: 不录。依据：触发本 unit 差异交互的前提是真实 Desktop 宿主的后台节点停机异常（`foreign_owner` / `gateway_config_mismatch` / 进程强杀失败），纯 Web `e2e-up.sh` 栈无 Desktop 宿主路由，完整端到端行为由 Rust `host_server` 真实 HTTP 路由集成测试 + React Testing Library 弹窗交互测试闭环覆盖。

## 风险与回退

- **风险 1**：`packages/product-contracts/src/desktop-http.ts` 触发 `desktop-shell-protocol` 校验；本单仅新增可选请求字段 `force?: boolean` 与可选响应字段 `notice?: string | null`，100% 向后兼容，须运行 `generate-desktop-http.ts --ack-shell-protocol` 同步快照。
- **风险 2**：修改 `packages/product-contracts/src/desktop-http.ts` 会触发 `check_platform_parity.py`；五端矩阵已按 `native-sync` / `platform-exempt` 完整对齐。
- **回退**：改动边界清晰，可整包安全回退。

## 一次性部署迁移

无。

## Runbook for Reviewer

- Rust 宿主与集成测试：`cargo test --manifest-path apps/desktop/Cargo.toml local_node` 与 `cargo test --manifest-path apps/desktop/Cargo.toml workspace_switch`
- 前端切换器测试：`cd src/IM/frontend && npx vitest run src/desktop/__tests__/desktop-multiworkspace-switcher.test.tsx`
- 契约门禁：`pnpm run check:client-contracts && pnpm exec tsx scripts/contract-inventory/index.ts --check`

## Milestones

| ID | 标题 | 依赖 | 并行组 | 范围 | 退出标准 |
|---|---|---|---|---|---|
| `M1` | Desktop 停止节点结构化结果分流、POSIX 子树强停与切换器无卡死交互 | — | A | `apps/node/src/lifecycle.ts`、`packages/product-contracts/src/desktop-http.ts`、`apps/desktop/src/generated_desktop_http.rs`、`scripts/contract-inventory/desktop-shell-protocol.snapshot.json`（如更新）、`apps/desktop/src/local_node.rs`、`apps/desktop/src/host_server/node_lifecycle.rs`、`apps/desktop/src/host_server/workspaces.rs`、`apps/desktop/src/host_server/server_switch.rs`、`apps/desktop/src/local_node/tests.rs`、`apps/desktop/src/host_server/tests/workspace_switch.rs`、`src/IM/frontend/src/desktop/desktop-workspace-switch-dialog.tsx`、`src/IM/frontend/src/desktop/__tests__/desktop-multiworkspace-switcher.test.tsx`、`docs/specs/im/desktop-client.md` | `[reviewer]` 1) `stop_managed_node_for_storage_key` 正确返回 `Stopped`/`ForeignOwner`/`ConfigMismatch`/`Failed` 并优先用 `session_owner_hint`；2) `update` 失败回滚 `keep_alive_in_background` 且不删 `.desktop-active.json`；3) `remove` 对 `ForeignOwner`/`ConfigMismatch` 保留 `.desktop-active.json` 并放行附 `notice`，对 `Failed` 默认 409 回滚并返回 `can_force_remove: true`，`force: true` 成功移除并保留 `.desktop-active.json`；4) 前端切换器展示失败/重试/仍要移除/`notice` 交互；`[worker]` Rust `cargo test`、Node/Frontend Vitest、`check:client-contracts`、`contract-inventory --check`、`docs-check`、`check_platform_parity.py` 全绿且独立审查 `Approved` |
