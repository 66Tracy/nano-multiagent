# Review — bugfix-1233-desktop-zero-unread-alert-dismiss

- Reviewed HEAD: `dfd679a3fc1997d129eae915bf02e9a9491b5ce9`
- Validated At: `dfd679a3fc1997d129eae915bf02e9a9491b5ce9`
- Base: `origin/develop`
- 整体结论: Approved

## 审查结果

| 检查项 | 判断 | 说明与证据 |
|---|---|---|
| 根因修复与状态机自审（R3-05） | pass | `ZeroUnreadAlertLedger` 在 `apps/desktop/src/taskbar_badge.rs` 维护有序活跃零未读提醒，复用 `DeliveredNotificationMeta` 与 `DismissFilter::matches`；`dismiss_notifications` 在 `os_notification_center_allowed` 之前对称调用 `host.ui_bridge.dismiss_taskbar_attention(&filter)`；`TauriUiCoordinator` 移除单标量 `pending_alert_route` 并统一收口至跨平台 `taskbar_attention`（`tray.rs` 从 1549 行净减至 1528 行，未触及显示缩放逻辑）。 |
| Desktop Notifications 单元测试 | pass | `cargo test --manifest-path apps/desktop/Cargo.toml --lib notifications`：35 passed, 0 failed（含 `deliver_os_notification_requests_taskbar_attention_only_for_active_session_and_clear_uses_clear_hook` 与 `end_to_end_zero_unread_approval_and_muted_mention_dismiss_through_tauri_coordinator`）。 |
| Desktop Tray 单元测试 | pass | `cargo test --manifest-path apps/desktop/Cargo.toml --lib tray`：11 passed, 0 failed（含 `tray_coordinator_dismisses_zero_unread_alerts_selectively_and_updates_dot` 与 `tray_click_target_route_prefers_pending_alert_falls_back_to_latest_unread_and_clears_on_session_reset`）。 |
| Desktop Taskbar Badge 单元测试 | pass | `cargo test --manifest-path apps/desktop/Cargo.toml --lib taskbar_badge`：8 passed, 0 failed（覆盖审批远端处理灭点并 `FLASHW_STOP`、多提醒回退至剩余提醒、静音已读/隐藏与加入申请清空、正未读>0 保持红点及跨会话/跨 scope 隔离）。 |
| 仓库治理与源码体积门禁 | pass | `check_source_size.py`（阻断 0 份，`tray.rs` 1549 -> 1528 行）、`check_change_unit_archived.py` 与 `check_platform_parity.py` 全部通过。 |

## 流程收口

- 总评: Approved
- 开放问题: 无
- 归档状态: 已归档至 `docs/changes/archive/bugfix-1233-desktop-zero-unread-alert-dismiss/`
