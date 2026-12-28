# bugfix-1226-sidebar-terminal-flow-and-ownership — 审查记录与验收证据

- **Reviewed HEAD**: `bf1861d6fb5448a90e833c7c0fe93311f81bdbe3`
- **最终结论**: `Approved`
- **覆盖问题**: 审计项 **R2-P05**（高输出终端防静默丢日志，采纳决策 D3）与 **R2-P06**（终端初始化、重启与工作区切换代次所有权）
- **Findings**: `0 CRITICAL / 0 WARNING`

## 审查结果

| 审查维度 | 判断 | 证据摘要 |
|---|---|---|
| R2-P05 混合背压与非静默截断 | `pass` | `DesktopTerminalStream` 仅对 `JSON.parse` 做 `try/catch` 不吞 `onOutput`/`onResync` 异常，透传 `skipped` 并提供幂等 `pause()`/`resume()`；`sidebar-terminal-runtime.ts` 实现 `64 KiB` 分片写入、`2 MiB` / `512 KiB` 写入回调水位背压、`8 MiB` 队列上限与异常截断计数；`sidebar-terminal-view.tsx` 渲染轻量可关闭截断提示条；后端 `TerminalFlowControl` + RAII `TerminalSubscriberGuard` 在断连/退出时立即释放暂停计数，不卡死后台子进程。 |
| R2-P06 单飞串行化与代次所有权 | `pass` | `SidebarTerminalManager` 引入 `Weak` per-tab 异步单飞锁与单调 `teardown_generation`；`handle_sidebar_terminal_create` 在 `resolve_terminal_cwd().await` 后及 `create_session_checked` 入表前双重核验 `context_epoch`/归属/代次，变更即返回 `409 desktop_session_changed`；支持 `force_new: true` 原子替换与 `reattached` 标记；前端迟到响应仅回收未复用且非当前采纳的新建会话，`handleRestart` 具备卸载与 `tabId` 守卫。 |
| 契约、单测与多端门禁 | `pass` | `packages/product-contracts/src/desktop-http.ts` 可选字段与 `desktop-shell-protocol.json`（macOS `12` / Windows `13`）、`generated_desktop_http.rs`、`generated_desktop_local.rs` 完整同步；Rust 11+5+1+5 项单测与宿主集成测试、前端 3 组 12 项 Vitest、`tsc -b`、`check:client-contracts` 与 `check_source_size.py` 全绿；新增/修改单测文件均严格 `<= 400` 行。 |

## 自动化验证记录

- Rust 终端与流控集成测试：`cargo test --lib sidebar_terminal` (`11 passed, 0 failed`)、`cargo test --lib host_server::tests::terminal` (`5 passed, 0 failed`)、`cargo test --lib host_server::tests::http_contract` (`5 passed, 0 failed`)、`cargo test --lib updater::tests::validates_manifests` (`1 passed, 0 failed`)
- 前端终端单测与类型检查：`npx vitest run src/desktop/desktop-terminal-stream.test.ts src/features/chat/artifacts/sidebar-terminal-runtime.test.ts src/features/chat/artifacts/sidebar-terminal.test.tsx` (`3 files, 12 passed`)、`npx tsc -b` 通过
- 契约与仓级检查：`pnpm run check:client-contracts` 通过、`python scripts/check_source_size.py` 阻断 `0` 份、`python -m pytest tests/unit/test_desktop_packaging.py -k test_desktop_shell_protocol_versions` 通过

## 流程收口

- **开放问题**: 无
- **归档路径**: `docs/changes/archive/bugfix-1226-sidebar-terminal-flow-and-ownership/`
