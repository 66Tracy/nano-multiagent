# feat-1205: Windows 任务栏未读数红色数字角标（1–9 / 9+）— 技术设计

## 整体思路

采用 **独立纯 Rust 高 DPI 位图渲染模块 + 平台分发统一入口 + 三处窗口生命周期同步点** 的最小根因设计：

1. **新增内聚模块 `apps/desktop/src/taskbar_badge.rs`（在 `apps/desktop/src/lib.rs` 声明 `pub mod taskbar_badge;`）**：
   - **数据结构与映射**：
     - `pub const BADGE_ICON_SIZE: u32 = 32;`（Windows 任务栏叠加图标规范推荐 `16×16` 逻辑尺寸，在 100%–200% DPI 下 `32×32` RGBA 由 DWM/Taskbar 高质量下采样，清晰无锯齿）；
     - `#[derive(Debug, Clone, Copy, PartialEq, Eq)] pub enum BadgeLabel { Digit(u8), NinePlus }`；
     - `pub fn badge_label(total_unread: u64) -> Option<BadgeLabel>`：`0 => None`，`1..=9 => Some(Digit(n as u8))`，`10.. => Some(NinePlus)`。
   - **纯 Rust 抗锯齿 RGBA 渲染器（`pub fn render_taskbar_badge_rgba(total_unread: u64) -> Option<(Vec<u8>, u32, u32)>`）**：
     - 圆形底盘：圆心 `(15.5, 15.5)`、外径 `r = 15.0`，使用 4×4 超采样（16 子像素）对圆边缘做平滑抗锯齿（圆外 alpha = 0，边缘平滑过渡，圆内实心红 `#E53935` `(229, 57, 53, 255)`，并加一圈极细深红/半透明外描边增强在浅色与深色 Windows 任务栏上的对比度）；
     - 居中粗体白色字形：内置高清晰 `5×7` 粗体像素点阵（数字 `1`–`9` 与 `+` 符号）：
       - 单个数字 `1..=9`：按 `3×3` 像素块放大为 `15×21` 严格居中绘制在 `32×32` 圆形内（留足四周红边）；
       - `9+`：按 `2×2` 像素块绘制 `9`（`10×14`）+ `2px` 间距 + `+`（`10×14`），总宽 `22×14`，严格水平垂直居中在 `32×32` 圆形内（四周留白 `5px` 以上，绝不触及圆弧边缘）；
     - 所有像素渲染代码无条件编译（不加 `#[cfg(windows)]` 门控），确保 macOS/Linux 本地 `cargo test` 即可直接验证全部 11 种状态（`0`、`1..=9`、`10+`）的 RGBA 尺寸、四角透明、红底像素、白字像素、字形唯一性与边界安全。
   - **跨平台窗口应用入口（`pub fn apply_window_unread_badge(win: &tauri::Window, total_unread: u64)`）**：
     - `#[cfg(target_os = "windows")]`：
       ```rust
       let icon = render_taskbar_badge_rgba(total_unread)
           .map(|(rgba, w, h)| tauri::image::Image::new_owned(rgba, w, h));
       let _ = win.set_overlay_icon(icon);
       ```
     - `#[cfg(not(target_os = "windows"))]`：
       ```rust
       let badge = if total_unread > 0 {
           Some(total_unread.min(i64::MAX as u64) as i64)
       } else {
           None
       };
       let _ = win.set_badge_count(badge);
       ```
2. **主窗口全生命周期三处同步（`apps/desktop/src/tray.rs`）**：
   - **同步点 1（复用隐藏窗口重新显示，`tray.rs:376-384`）**：在 `if let Some(win) = app.get_window(MAIN_WINDOW_LABEL)` 内 `win.show()` / `win.unminimize()` 之后读取 `let current_unread = *self.tray_unread.lock().unwrap();` 并调用 `crate::taskbar_badge::apply_window_unread_badge(&win, current_unread);`，确保窗口从系统托盘恢复至任务栏时立即可见已累积的未读角标；
   - **同步点 2（新建主窗口，`tray.rs:511-516`）**：将 `win.set_badge_count(...)` 替换为 `crate::taskbar_badge::apply_window_unread_badge(&win, current_unread);`；
   - **同步点 3（实时未读变更，`tray.rs:637-644`）**：将 `win.set_badge_count(badge)` 替换为 `crate::taskbar_badge::apply_window_unread_badge(&win, total_unread);`。
   - `apps/desktop/src/tray.rs` 总净变动 ≤ +3 行，绝不恶化该存量文件的行数，所有新逻辑收敛在约 200 行的 `apps/desktop/src/taskbar_badge.rs` 中。
3. **单元测试（内嵌在 `apps/desktop/src/taskbar_badge.rs` `#[cfg(test)] mod tests`）**：
   - 验证 `badge_label` 边界：`0 -> None`、`1..=9 -> Digit(1..=9)`、`10 -> NinePlus`、`99 -> NinePlus`、`u64::MAX -> NinePlus`；
   - 验证 `render_taskbar_badge_rgba(0)` 返回 `None`；
   - 验证 `1..=9` 与 `10`/`99` 返回 `Some((rgba, 32, 32))`，长度恰为 `4096`；四角 `(0,0)/(31,0)/(0,31)/(31,31)` 完全透明（`alpha == 0`）；圆内存在大量纯红底像素与居中白色字形像素；所有白色像素严格落在安全内圆（`r <= 13.5`）内不被圆弧裁切；`1..=9` 与 `9+` 全部 10 个状态的渲染字节两两互不相同，且 `10` 与 `99` 渲染字节完全一致。

## 五端对齐矩阵

| 端 | 处置状态 | 说明 |
|---|---|---|
| `Web` | `platform-exempt` | Web 浏览器端无操作系统任务栏图标叠加角标 API |
| `Desktop (macOS)` | `native-sync` | 统一经 `apps/desktop/src/taskbar_badge.rs::apply_window_unread_badge` 走 `win.set_badge_count`（并增加 `i64::MAX` 安全钳制），保持既有 macOS Dock 角标行为与托盘同步完全一致 |
| `Desktop (Windows)` | `native-sync` | 新增 `32×32` 红色圆形数字角标（`1–9` / `9+`、归零清除）经 `win.set_overlay_icon` 渲染至 Windows 任务栏图标，并覆盖新建窗口、实时未读变更与托盘恢复显示三处时机 |
| `iOS` | `platform-exempt` | iOS 客户端未读角标由原生 iOS / APNs 独立管理，不共享 Rust `apps/desktop` 宿主 |
| `Node (macOS / Windows / Linux)` | `platform-exempt` | 仅改动 Desktop 原生窗口角标渲染，不涉及 `apps/node/` 节点运行时 |

## 契约层增量 (delta-spec)

- `docs/specs/im/desktop-client.md`（锚点：`### Requirement: Desktop 主窗口保持既有 IM 业务权限、原生通知直达与按服务及账号隔离` 下的 `#### Scenario: 主窗口完整承载既有 IM 业务并支持原生通知直达`）：
  - **MODIFIED**：保留该 Scenario 既有全部条款，补充双端系统图标未读角标呈现细节：应用图标未读状态在 macOS 上经 Dock 数字角标呈现，在 Windows 上经任务栏叠加红色数字角标呈现（`1–9` 显示具体数字，`≥ 10` 显示 `9+`，未读归零时清除；主窗口首次打开与从系统托盘重新显示时同步应用当前未读角标），与系统托盘未读提示保持实时一致。

## 本次审查安排

| 审查编组 | 必须回答的问题 / 对应目标 | 能力与使用阶段 | 证据方法、范围与共享定位 |
|---|---|---|---|
| 编组 1：Windows 任务栏角标渲染正确性、全生命周期同步与跨平台编译安全审查 | 1. `taskbar_badge.rs` 渲染的 `32×32` RGBA 位图是否在 `0` 返回 `None`、`1..=9` 与 `9+` 居中清晰且无越界/裁切/panic，macOS 与 Windows 条件编译路径均无未使用代码告警；<br>2. `tray.rs` 新建主窗口、从托盘恢复显示主窗口、以及 `update_unread_badge` 三处是否全部同步更新角标且锁作用域短小无死锁风险；<br>3. `docs/specs/im/desktop-client.md` delta-spec 锚点与五端对齐矩阵是否准确合规。 | `change-code-review`（Gate 4） | 核查完整 git diff、`cargo test --manifest-path apps/desktop/Cargo.toml taskbar_badge`、`cargo check --manifest-path apps/desktop/Cargo.toml`、`check_source_size.py`、`check_platform_parity.py`、`docs_check.py`。 |

**关键旅程录屏**：不需要（本单仅修改原生桌面 Rust 任务栏叠加图标绘制与平台调用，不涉及 Web/前端页面交互变动）。

## 风险与回退

- **风险 1**：Windows-only `#[cfg(target_os = "windows")]` 代码块在 macOS 本地不编译执行；须对照已核实的 Tauri 2.12.7 `Window::set_overlay_icon(&self, icon: Option<Image<'_>>) -> crate::Result<()>` 与 `tauri::image::Image::new_owned(Vec<u8>, u32, u32)` 精确签名编写，确保 Windows CI 一次编译通过，并在纯 Rust 层覆盖全部 11 种状态的位图单元测试。
- **风险 2**：`tray.rs` 中若在持有 `self.tray_unread` 锁期间调用 Tauri 窗口 API 可能引发锁顺序风险；须先复制出 `u64` 值立即释放锁后再调用 `apply_window_unread_badge`。
- **回退**：改动仅涉及新增单文件 `apps/desktop/src/taskbar_badge.rs` 与 `tray.rs` 三行调用，可随时无副作用回退。

## 一次性部署迁移

无。

## Runbook for Reviewer

- Rust 角标与托盘测试：`cargo test --manifest-path apps/desktop/Cargo.toml taskbar_badge` 及 `cargo test --manifest-path apps/desktop/Cargo.toml tray::tests`
- Rust 全量编译检查：`cargo check --manifest-path apps/desktop/Cargo.toml --tests`
- 仓级门禁：`python3 scripts/check_source_size.py && python3 scripts/check_platform_parity.py && python3 scripts/docs_check.py`

## Milestones

| ID | 标题 | 依赖 | 并行组 | 范围 | 退出标准 |
|---|---|---|---|---|---|
| `M1` | Windows 任务栏红色数字角标渲染模块与主窗口全生命周期同步 | — | A | `apps/desktop/src/taskbar_badge.rs`（新建）、`apps/desktop/src/lib.rs`、`apps/desktop/src/tray.rs`、`docs/specs/im/desktop-client.md` | `[reviewer]` 1) `taskbar_badge.rs` 纯 Rust `32×32` 抗锯齿 RGBA 渲染覆盖 `0` / `1..=9` / `9+`（安全内圆无裁切、四角透明、10 态字形互异）且 Windows 精确调用 `win.set_overlay_icon`、macOS 保持 `win.set_badge_count`；2) `tray.rs` 覆盖新建主窗口、托盘恢复显示与 `update_unread_badge` 三处时机且先释放锁再调窗口 API；3) `docs/specs/im/desktop-client.md` delta-spec 对齐；`[worker]` `cargo test`、`cargo check --tests`、`check_source_size.py`、`check_platform_parity.py`、`docs_check.py` 全绿且独立审查 `Approved` |
