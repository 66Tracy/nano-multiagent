# feat-1216: Windows 任务栏新消息原生高亮提醒与去 Desktop 后缀更名 — 技术设计

## 整体思路

围绕两个目标做精准、低风险、零升级破坏的最小根因改造：

### 1. Windows 任务栏高亮状态机与 Win32 `FlashWindowEx` 分发（替换 `set_overlay_icon`）

- **重构 `apps/desktop/src/taskbar_badge.rs`**：
  - 删除 `BADGE_ICON_SIZE`、`BadgeLabel`、`badge_label`、`DIGIT_GLYPHS_5X7`、`PLUS_GLYPH_3X5`、`render_taskbar_badge_rgba` 及全部 32×32 RGBA 位图渲染与预览导出代码。
  - 引入跨平台无条件编译的纯状态机 `WindowsTaskbarAttentionTracker` 与动作枚举 `WindowsTaskbarAttentionAction { Noop, Highlight, Clear }`：
    - 内部状态：`last_unread: Option<u64>`（初始 `None`，确保冷启动与切换账号/服务后首次同步只建立基线，不为既有历史未读误闪）与 `highlighted: bool`（初始 `false`）。
    - `on_unread_updated(&mut self, total_unread: u64, has_taskbar_button: bool, is_focused: bool) -> WindowsTaskbarAttentionAction`：
      - `let prev = self.last_unread; self.last_unread = Some(total_unread);`
      - 若 `prev` 为 `None`（本会话首次同步基线）：返回 `Noop`；
      - 若 `total_unread == 0`：仅在 **从正数真正归零**（`prev.is_some_and(|p| p > 0)`）且 `self.highlighted` 为真时，置 `self.highlighted = false` 并在 `has_taskbar_button` 为真时返回 `Clear`，否则返回 `Noop`（从而当 `prev == Some(0)` 且 `total_unread == 0` 时不会误清除静音 `@提及`/待决审批触发的高亮）；
      - 若 `prev.is_some_and(|p| total_unread > p)`：当 `has_taskbar_button && !is_focused && !self.highlighted` 时置 `self.highlighted = true` 并返回 `Highlight`，否则 `Noop`；
      - 其余（`0 < total_unread <= prev`）：返回 `Noop`。
    - `on_eligible_notification(&mut self, has_taskbar_button: bool, is_focused: bool) -> WindowsTaskbarAttentionAction`：
      - 当 `has_taskbar_button && !is_focused && !self.highlighted` 时置 `self.highlighted = true` 并返回 `Highlight`，否则 `Noop`。
    - `on_window_focused(&mut self) -> WindowsTaskbarAttentionAction`：
      - 若 `self.highlighted` 为真则置 `false` 并返回 `Clear`，否则 `Noop`。
    - `on_window_hidden(&mut self)`：置 `self.highlighted = false`（保留 `last_unread` 基线，防止重新显示后误闪）。
    - `on_session_cleared(&mut self, has_taskbar_button: bool) -> WindowsTaskbarAttentionAction`：
      - 置 `self.last_unread = None`；若 `self.highlighted` 为真则置 `false`，在 `has_taskbar_button` 为真时返回 `Clear`，否则返回 `Noop`。
  - **直接调用 Win32 `FlashWindowEx`（绕过 `tao-0.37.3` `GetActiveWindow()` 提前返回限制）**：
    - `apps/desktop/Cargo.toml` 已依赖 `windows = { version = "0.62", features = [..., "Win32_UI_WindowsAndMessaging", ...] }`。
    - `pub fn apply_windows_taskbar_attention(win: &tauri::Window, action: WindowsTaskbarAttentionAction)`：
      - `#[cfg(target_os = "windows")]`：`Highlight` 构造 `FLASHWINFO { cbSize, hwnd: HWND(raw_hwnd.0 as *mut _), dwFlags: FLASHW_TRAY, uCount: 4, dwTimeout: 0 }` 调用 `FlashWindowEx`（轻闪后保持 Windows 10/11 原生强调色/橙色高亮，不传 `FLASHW_TIMERNOFG` 避免无限持续闪烁）；`Clear` 无条件构造 `FLASHW_STOP, uCount: 0` 调用 `FlashWindowEx`（即使窗口正处于聚焦瞬间、仍在 4 次闪动途中，也能立即可靠熄灭，不受 `tao` `GetActiveWindow()` 提前返回影响）；`Noop` 直接返回。
      - `#[cfg(not(target_os = "windows"))]`：`let _ = (win, action);` 空操作（macOS 不弹跳 Dock 图标）。
    - `pub fn apply_macos_dock_badge(win: &tauri::Window, total_unread: u64)`：
      - `#[cfg(not(target_os = "windows"))]`：保持既有 `win.set_badge_count` 逻辑并钳制 `total_unread.min(i64::MAX as u64) as i64`。
      - `#[cfg(target_os = "windows")]`：`let _ = (win, total_unread);` 空操作（Windows 不再调用 `set_overlay_icon`）。

- **接入 `apps/desktop/src/tray.rs`、`apps/desktop/src/notifications/{ui,unread,delivery}.rs`**：
  - `DesktopUiBridge`（`notifications/ui.rs`）新增两个带默认实现的扩展方法，保证既有单测与 mock 实现零破坏：
    - `fn clear_unread_badge(&self) { self.update_unread_badge(0); }`（供 `NotificationCenterState::clear_conversations` 在退出登录/切换账号/切换服务时调用，区分会话清零与普通会话更新）；
    - `fn request_taskbar_attention(&self) {}`（在 `NoopUiBridge` 中额外递增 `taskbar_attention_count: Mutex<u64>` 便于单测核验）。
  - `NotificationCenterState::clear_conversations`（`notifications/unread.rs:94-98`）改为调用 `ui.clear_unread_badge()`：
    - `NoopUiBridge` 自动委托 `update_unread_badge(0)`，既有单测完全兼容；
    - `TauriUiCoordinator` 在 `clear_unread_badge` 中将 `tray_unread` 归零、同步托盘文案与 macOS Dock 角标为 0，并在 Windows 下调用 `tracker.on_session_cleared(...)` 使 `last_unread` 保持 `None`（绝不把清零的 `0` 提前写为新会话基线）并熄灭任何残留高亮。
  - `deliver_os_notification`（`notifications/delivery.rs`）在 `os_notification_center_allowed` 门控之前增加会话作用域保护调用：
    ```rust
    host.with_notification_session(active, || {
        host.ui_bridge.request_taskbar_attention();
    });
    ```
    这样既避免跨账号/跨服迟到事件误亮当前会话任务栏，也允许隔离运行宿主在不污染正式版通知中心的前提下完整触发窗口自身任务栏高亮。
  - `TauriUiCoordinator`（`tray.rs`）：
    - 新增 `#[cfg(target_os = "windows")] taskbar_attention: Arc<Mutex<crate::taskbar_badge::WindowsTaskbarAttentionTracker>>`（macOS 条件编译完全无 `dead_code` 告警；使用 `Arc<Mutex<...>>` 使 `run_on_main_thread(move || ...)` 闭包直接克隆 `Arc`，无需通过 `app.state` 反向查找）；
    - Windows 实时窗口态读取辅助函数 `#[cfg(target_os = "windows")] fn windows_taskbar_window_state(win: &tauri::Window) -> (bool, bool)`：
      - `has_taskbar_button = win.is_visible().unwrap_or(false)`（最小化时仍为 `true`，隐藏至托盘时为 `false`）；
      - `is_focused = win.is_focused().unwrap_or(false) && !win.is_minimized().unwrap_or(false)`；
    - `update_unread_badge(total_unread)`：
      - 更新 `tray_unread`；若 `app_handle` 尚未绑定（pre-`bind_app`），在 Windows 上仍推进 `tracker.on_unread_updated(total_unread, false, false)` 以防基线漂移后返回；
      - 切到主线程更新托盘状态行与 tooltip、在 macOS 调用 `apply_macos_dock_badge(&win, total_unread)`、在 Windows 读取主窗口 `(has_taskbar_button, is_focused)`（无主窗口时按 `(false, false)` 推进基线），短临界区计算 `action` 并立即释放锁，再调用 `apply_windows_taskbar_attention(&win, action)`；
    - `clear_unread_badge()` 与 `clear_session_navigation()`：
      - 在 Windows 下短临界区调用 `tracker.on_session_cleared(has_taskbar_button)`（主线程读窗口态；pre-`bind_app` 或无窗口时按 `false`），释放锁后若需 `Clear` 则调用 `apply_windows_taskbar_attention(&win, Clear)`；
    - `request_taskbar_attention()`：
      - 仅 `#[cfg(target_os = "windows")]` 生效，切到主线程读取主窗口 `(has_taskbar_button, is_focused)`，短临界区调用 `tracker.on_eligible_notification(...)`，释放锁后调用 `apply_windows_taskbar_attention(&win, action)`；
    - `WindowEvent::Focused(true)`：先释放 `attention` 锁，再在 Windows 下短临界区调用 `tracker.on_window_focused()`，释放锁后调用 `apply_windows_taskbar_attention(&win, action)`；
    - `WindowEvent::CloseRequested` 隐藏至托盘：先释放 `app_handle` 锁，再在 Windows 下调用 `tracker.on_window_hidden()`；
    - `ensure_main_window`（复用已有隐藏/最小化窗口与新建主窗口）：macOS 保持 `apply_macos_dock_badge(&win, current_unread)`；Windows 在复用窗口路径调用 `tracker.on_window_focused()` 释放锁后应用 `apply_windows_taskbar_attention(&win, action)`（新建窗口路径复位 `on_window_focused()`），并彻底删除 `schedule_windows_taskbar_badge_resync`。

### 2. Windows 用户可见名称去 `Desktop` 后缀（统一为 `Crewden`）

逐点修改并明确保留边界：

| 文件 | 修改项 | 说明 |
|---|---|---|
| `packaging/desktop/windows/CrewdenDesktop.iss` | `AppName=Crewden`；`[Icons]` 快捷方式名改为 `{userprograms}\Crewden` 与 `{userdesktop}\Crewden`；`[InstallDelete]` 新增删除 `{userprograms}\Crewden Desktop.lnk` 与 `{userdesktop}\Crewden Desktop.lnk`；协议值 `URL:Crewden`；`[Messages]` 与 `[CustomMessages]` 英文/中文文案中 `Crewden Desktop` 改为 `Crewden` | 保持 `AppId`、`DefaultDirName`、`CrewdenDesktop.exe`、`OutputBaseFilename`、`Software\Crewden\Desktop`、`CrewdenDesktop` 自启键与 `work.crewden.desktop` AUMID 不变，保证旧版覆盖安装无缝升级且不残留旧快捷方式 |
| `apps/desktop/src/tray.rs` | `format_tray_tooltip` 与初始化 `.tooltip("Crewden")` 改为 `Crewden` / `Crewden（N 条未读）` / `Crewden (N unread)` | 与主窗口标题及托盘菜单状态行 `Crewden 常驻在线` 保持一致 |
| `apps/desktop/src/notifications/windows_notify.rs` | `proto_key` 默认值 `"URL:Crewden"` | 与 `.iss` 注册表协议说明一致 |
| `apps/desktop/src/config/diagnostics.rs` & `apps/desktop/src/config/paths.rs` | 报错文案与 Windows `MessageBoxW` / macOS `display alert` 标题改为 `Crewden` | 去除启动错误弹窗与存储位置报错中的 `Desktop` 后缀 |
| `apps/desktop/src/lib.rs` | 单实例启动竞争提示改为 `"另一个 Crewden 实例正在启动中，请稍候片刻重试。"` | 面向用户的中文提示去 `Desktop` |
| `apps/desktop/src/host_server/startup_page.rs` & `apps/desktop/ui-placeholder/index.html` | `<title>Crewden</title>`、`<span class="brand-name">crewden</span>`、`Starting Crewden…` | 首次启动准备页与占位页品牌名统一为 `Crewden` |
| `packaging/desktop/windows/DesktopGatewayHost.cs` | `MessageBox.Show(..., "Crewden", ...)` 与计划任务描述 `"Crewden update coordinator"` | 宿主确认弹窗标题与计划任务描述去 `Desktop` |
| `packaging/desktop/windows/smoke.ps1` & `tests/unit/test_desktop_packaging.py` | 快捷方式路径断言更新为 `Crewden.lnk`，并在 `smoke.ps1` 安装前预埋旧 `Crewden Desktop.lnk` 验证 `[InstallDelete]` 清理；在 `test_desktop_packaging.py` 新增 `AppName=Crewden` 与旧 `.lnk` 清理断言 | 锁定回归防护 |

## 五端对齐矩阵

| 端 | 处置状态 | 说明 | 下游验证投影 |
|---|---|---|---|
| `Web` | `platform-exempt` | Web 浏览器端无操作系统任务栏高亮 API，也不涉及 Windows 安装包与快捷方式命名 | 无需额外 Web 改动与测试 |
| `Desktop (macOS)` | `native-sync` | 保持既有 `win.set_badge_count` Dock 数字角标行为不变（经 `apply_macos_dock_badge` 分发，不触发 Dock 弹跳）；同步享受托盘 tooltip、启动准备页与原生错误弹窗统一为 `Crewden` 的一致性改进 | macOS CI 编译 + `cargo test --lib` 验证 `#[cfg(not(target_os = "windows"))]` 零告警 |
| `Desktop (Windows)` | `native-sync` | 移除任务栏红色数字叠加角标（`set_overlay_icon`），改为基于 Win32 `FlashWindowEx`（`FLASHW_TRAY` / `FLASHW_STOP`）的原生任务栏高亮及熄灭机制；安装器 `AppName`、桌面/开始菜单快捷方式（含旧 `.lnk` 升级清理）、托盘提示、协议说明、弹窗与启动页统一去 `Desktop` 后缀为 `Crewden` | Windows 本机 `cargo test` + `pytest tests/unit/test_desktop_packaging.py` + Windows 原生窗口/托盘实机验证 + Windows CI 打包与 `smoke.ps1` |
| `iOS` | `platform-exempt` | 原生 iOS 客户端未读角标与应用显示名由 iOS bundle 与 APNs 独立管理，不共享 Rust `apps/desktop` 宿主或 Windows 安装包 | 无需额外 iOS 改动与测试 |
| `Node (macOS / Windows / Linux)` | `platform-exempt` | 仅改动 Desktop 原生窗口提醒、托盘/弹窗文案与 Windows 安装包元信息，不涉及 `apps/node/` 节点运行时行为 | 无需额外 Node 改动与测试 |

## 契约层增量 (delta-spec)

- `docs/specs/im/desktop-client.md`（并同步顶栏 `> 对齐: feat-1216`）：
  1. 锚点：`### Requirement: Desktop 客户端支持零命令行首次接入与已有后台节点平滑接管` 下的 `#### Scenario: Windows 安装向导默认勾选桌面快捷方式并支持运行中平滑覆盖升级`
     - **MODIFIED**：补充 Windows 应用显示名称与快捷方式契约——安装器注册的应用名称、开始菜单与桌面快捷方式及托盘悬停提示统一展示为 `Crewden`（不附带 `Desktop` 后缀），且旧版覆盖升级时自动清理遗留的 `Crewden Desktop.lnk` 快捷方式同时完整保留原安装目录、节点身份与升级兼容标识。
  2. 锚点：`### Requirement: Desktop 主窗口保持既有 IM 业务权限、原生通知直达与按服务及账号隔离` 下的 `#### Scenario: 主窗口完整承载既有 IM 业务并支持原生通知直达`
     - **MODIFIED**：将 Windows 任务栏未读呈现由「任务栏叠加红色数字角标（`1–9` / `9+`）」更新为「不再叠加红点或数字角标，改为在主窗口拥有任务栏图标且未聚焦（含最小化与后台遮挡）时，收到新未读消息、静音会话 `@提及` 或待决审批等符合提醒资格的事件后触发 Windows 原生任务栏高亮，并在切回聚焦主窗口、未读从正数归零或切换账号/服务退出登录时自动熄灭；冷启动与切服首次同步建立基线、重连同值同步或已高亮态不重复闪动」，同时保留 macOS Dock 数字角标与双端系统托盘实时未读提示。

## 本次审查安排

- 桌面操作范围：托盘、通知、系统确认

| 审查编组 | 必须回答的问题 / 对应目标 | 能力与使用阶段 | 证据方法、范围与共享定位 |
|---|---|---|---|
| 编组 1：Windows 任务栏高亮状态机、Win32 `FlashWindowEx` 熄灭可靠性、去 Desktop 更名完整性与升级兼容性审查 | 1. `taskbar_badge.rs` 状态机是否精确覆盖冷启动/切服首次基线不误闪、未读递增/不变/递减/归零、零未读静音 `@提及`/审批通知不被 `0 -> 0` 误清、会话清零可靠熄灭、聚焦熄灭、最小化/后台/隐藏至托盘边界、无重复闪动，且代码彻底无 `set_overlay_icon` 残留；<br>2. Windows 是否直接通过 `win.hwnd()` + Win32 `FlashWindowEx`（`FLASHW_TRAY, 4` / 无条件 `FLASHW_STOP, 0`）实现高亮与熄灭，`tray.rs` 与 `notifications/delivery.rs` 是否先释放锁再调 Win32 API、带 `with_notification_session` 作用域保护，且 macOS 条件编译零告警、Dock 角标零退化；<br>3. `CrewdenDesktop.iss` 与 Rust/C# 宿主中所有面向用户的 Windows `Crewden Desktop` 已统一为 `Crewden`，`[InstallDelete]` 清理旧 `.lnk`，且 `AppId`、`DefaultDirName`、`CrewdenDesktop.exe`、注册表自启键、`work.crewden.desktop` 与 `crewden-desktop://` 均保持向后兼容；<br>4. `docs/specs/im/desktop-client.md` delta-spec、五端对齐矩阵及《桌面原生验收表》准确合规并通过全部仓级门禁。 | `change-code-review`（Gate 4） | 核查完整 git diff、运行 Windows 本机 `cargo test --manifest-path apps/desktop/Cargo.toml`、`pytest tests/unit/test_desktop_packaging.py`、Windows 本机编译后的真实可执行文件原生窗口与任务栏高亮/托盘实测证据，以及 `check_source_size.py`、`check_platform_parity.py`、`docs_check.py`、`check_desktop_acceptance.py --base-ref origin/develop`。 |

**关键旅程录屏**：不需要（本单仅修改 Windows 原生任务栏提醒机制、宿主提示与安装包元信息，不涉及 Web 前端页面旅程变动）。

## 风险与回退

- **风险 1**：旧版用户已安装 `Crewden Desktop`，升级后若不删除旧 `.lnk` 会在桌面/开始菜单看到两个图标。通过 `[InstallDelete]` 显式删除 `{userprograms}\Crewden Desktop.lnk` 与 `{userdesktop}\Crewden Desktop.lnk` 根除，并在 `test_desktop_packaging.py` 与 `smoke.ps1` 中锁定。
- **风险 2**：若误改 `AppId`、`CrewdenDesktop.exe`、`DefaultDirName` 或 `HKCU\...\Run\CrewdenDesktop` 会破坏覆盖升级和开机自启。设计已明确只改用户可见展示名，所有内部路径与标识保持原样。
- **风险 3**：若 `tray.rs` 在持有 `taskbar_attention` / `attention` / `app_handle` 互斥锁期间调用 Win32 API 或嵌套锁可能触发死锁。设计强制在短临界区计算 `WindowsTaskbarAttentionAction` 并立即释放锁后再调用 `apply_windows_taskbar_attention`。
- **回退**：改动集中于 `taskbar_badge.rs`、`tray.rs`、`notifications/{ui,unread,delivery,windows_notify}.rs`、`CrewdenDesktop.iss` 与少量文案文件，可整单无副作用回退。

## 一次性部署迁移

无。

## Runbook for Reviewer

- Rust 桌面单测：`cargo test --manifest-path apps/desktop/Cargo.toml --lib taskbar_badge`、`cargo test --manifest-path apps/desktop/Cargo.toml --lib tray::tests`、`cargo test --manifest-path apps/desktop/Cargo.toml --lib notifications`
- Rust 全量编译检查：`cargo check --manifest-path apps/desktop/Cargo.toml --tests`
- 打包契约单测：`pytest tests/unit/test_desktop_packaging.py`
- 仓级门禁：`python scripts/check_source_size.py`、`python scripts/check_platform_parity.py`、`python scripts/docs_check.py`、`python scripts/check_desktop_acceptance.py --base-ref origin/develop`

## Milestones

| ID | 标题 | 依赖 | 并行组 | 范围 | 退出标准 |
|---|---|---|---|---|---|
| `M1` | Windows 任务栏高亮状态机替换叠加角标 + Windows 全链路更名 `Crewden` + 契约与测试同步 | — | A | `apps/desktop/src/taskbar_badge.rs`、`apps/desktop/src/tray.rs`、`apps/desktop/src/tray_tests.rs`、`apps/desktop/src/notifications/{ui,unread,delivery,windows_notify}.rs`、`apps/desktop/src/config/{diagnostics,paths}.rs`、`apps/desktop/src/lib.rs`、`apps/desktop/src/host_server/startup_page.rs`、`apps/desktop/ui-placeholder/index.html`、`packaging/desktop/windows/{CrewdenDesktop.iss,DesktopGatewayHost.cs,smoke.ps1}`、`tests/unit/test_desktop_packaging.py`、`docs/specs/im/desktop-client.md` | `[reviewer]` 1) Windows 任务栏无 `set_overlay_icon` 残留，改为 `WindowsTaskbarAttentionTracker` + 直接 Win32 `FlashWindowEx`（`FLASHW_TRAY` / 无条件 `FLASHW_STOP`），覆盖冷启动/切服首次基线不误闪、零未读通知不被 `0 -> 0` 误清、聚焦/归零/切服可靠熄灭、防重闪与 macOS Dock 零退化；2) Windows 用户可见名称统一去 `Desktop` 改为 `Crewden`，升级清理旧 `.lnk`，内部升级标识零破坏；3) Windows 本机测试、打包契约单测、真机验证与全部仓级门禁全绿且独立审查 `Approved` |
