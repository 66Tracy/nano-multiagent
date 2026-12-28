# M2 Windows 10/11 x64 真机与打包验收证据（feat-1218）

## 运行现场与版本

- **Windows 实机**: Microsoft Windows 10 Pro `10.0.19045` (`AMD64` / x64)，Tailscale `100.78.44.104`（`pc-20240105xlxx`）
- **Windows 隔离 worktree**: `C:\Temp\feat-1218-wt`（提交 `08f06b5ad`，Node `v24.22.1`，pnpm `11.7.0`，Cargo `1.101.0`，系统内置 `C:\Windows\System32\tar.exe`）
- **Windows 隔离运行根（保活待独立审查）**: `C:\Temp\feat-1218-runtime`（通过反向 SSH 隧道接入同一隔离 IM 栈 `http://127.0.0.1:53964` / `NODE_ID=wt-feat-1218-win10-x64`，运行于解锁的交互控制台 Session 1）
- **官方打包产物校验**:
  - `cua-driver-rs-0.87.0-windows-x86_64-cli.zip`：18,323,680 bytes，实机下载并校验 SHA-256 `3318de3886c23a0724a31b163daf24260e8ccce78384299cb0e58ad6ea4bd03b` 完全匹配。
- **原始轨迹与产物定位**:
  - Windows DSH 数据库：`C:\Temp\feat-1218-runtime\.dsh-runtime\wt-feat-1218-win10-x64\global.sqlite3`（`node_work_items` seq 1–314）
  - Windows 落盘专属 Skill：`C:\Temp\feat-1218-runtime\owner\builtin-skills\computer\nano-computer-use\SKILL.md`
  - 解压后驱动与就绪标记：`C:\Temp\feat-1218-runtime\helpers\cua-driver\{cua-driver.exe,cua-driver-uia.exe}` 与 `C:\Temp\feat-1218-runtime\helpers\.cua-driver-ready.json`（`version: "0.87.0"`）
- **关键旅程录屏与真机截图（仓外持久目录，纯文本路径）**:
  - `/Users/czj/.cache/nano-evidence/journeys/feat-1218-computer-use-upgrade-and-windows/02-windows-desktop-control.mp4`
  - `/Users/czj/.cache/nano-evidence/journeys/feat-1218-computer-use-upgrade-and-windows/02-windows-desktop-control-contact.png`
  - `/Users/czj/.cache/nano-evidence/journeys/feat-1218-computer-use-upgrade-and-windows/win-frame-01-settings-capabilities.png`
  - `/Users/czj/.cache/nano-evidence/journeys/feat-1218-computer-use-upgrade-and-windows/win-frame-06-w4-browser-guardrails.png`
  - `/Users/czj/.cache/nano-evidence/journeys/feat-1218-computer-use-upgrade-and-windows/window-5554b9d7-715b-445b-8a3d-49af90fbef11.png`（记事本输入前，未激活灰标题栏）
  - `/Users/czj/.cache/nano-evidence/journeys/feat-1218-computer-use-upgrade-and-windows/window-f909f5d1-50cd-4233-965d-f4f6cf9d6be7.png`（记事本输入 `Nano Windows 0.87.0 OK` 后，未激活灰标题栏）

## 验证结果摘要

| 验证项 | 方法与真实观察 | 结果 |
|---|---|---|
| Windows 原生构建与 Rust/Vitest 测试 | `pnpm build` + `build-node-release.mjs` 通过；`cargo test --manifest-path apps/desktop/Cargo.toml desktop_driver` **2/2 通过**（实机 `tar.exe -xf` 解压并校验双可执行文件）；`vitest computer-desktop-upgrade-and-windows.test.ts` **9/9 通过** | Pass |
| 零手工安装冷启动与无残留进程 | 启动前本机无 `cua-driver`（`%LOCALAPPDATA%\Programs\Cua`、`trycua` 与 `helpers\` 均为空）；Windows Node 启动自动校验 SHA-256 并经 `tar.exe -xf` 解压 `cua-driver.exe` + `cua-driver-uia.exe` 与 `.cua-driver-ready.json`（`0.87.0`）；IM 上报 `desktop_permissions = { platform: "win32", available: true, state: "ready", install_source: "bundled" }`；停止节点后 `tasklist` 核实 0 个残留 `cua-driver.exe` 进程 | Pass |
| Session 0 非交互会话 fail-closed | 在 SSH Session 0 直接调用 `desktopStatus()`，真实 `cua-driver.exe 0.87.0 doctor --json` 上报 `interactive session` Session 0 探针，正确返回 `available: false, state: "start_failed"` | Pass |
| Windows 分平台 Skill 与设置页无 Mac 误文案 | 同步落盘 `nano-computer-use/SKILL.md` 为纯 Windows 版（`# Nano Computer Use (Windows)`，frontmatter 与正文均无 macOS 权限项）；Web 设置页 `/settings/agents/win-verifier` 实测就绪静默态、`SETTINGS_HAS_MAC_WORD=false` | Pass |
| W1：真实模型后台无感操作 Windows 记事本 | `Windows 助手` 顺序执行 `status` → `list_apps` → `launch_app("notepad.exe")` → `list_windows` → `bind` → `snapshot` + `since:"latest"`（`no_change`）→ `screenshot` → 后台 `type("Nano Windows 0.87.0 OK")` → 重绑 `*无标题 - 记事本` → `screenshot` + `snapshot` 核验；两张真机窗口截图均为未激活灰标题栏，全程不抢焦点、不挪鼠标 | Pass |
| W2：UWP 计算器命中 `background_unavailable` → 确认后单步前台 → 恢复后台 | `Windows 助手` 用 AUMID `Microsoft.WindowsCalculator_8wekyb3d8bbwe!App` 枚举并绑定 `ApplicationFrameHost.exe` 托管的计算器窗口，后台像素点击 `(100, 250)` 命中宿主 `background_unavailable` 拦截且未静默切前台；主人明确授权后仅该单步用 `delivery_mode: "foreground"`（`SendInput`）成功，随后立即恢复后台模式复拍并内嵌截图回报 | Pass |
| W4：Windows Chrome `@playwright/mcp 0.0.88` 回归与桌面护栏 | 独立会话执行 `browser.open(http://127.0.0.1:15396/login, mode:"isolated")` → `snapshot` → `screenshot` → `close_tab`，成功读取标题 `Crewden — Beyond chat. Work with AI over time.` 并回传截图；遵守规范不直接查询 `ApplicationFrameHost.exe`；对计算器发 `Alt+F4` 被宿主硬拦截：`Error: System-level quit, window-switching, or shell hotkeys are forbidden in desktop control.` | Pass |
| 管理员窗口（UIPI）边界说明 | 远端测试机使用 Windows 内置 `Administrator` 账号（`FilterAdministratorToken=0`，`whoami /groups` 为 `High Mandatory Level`），未修改宿主系统注册表降权；Windows UIPI 错误映射（`background_uipi_blocked` / `higher-integrity` → 明确止步提示）与 Skill 规则已通过跨平台单测覆盖，真机同权限环境下无法触发跨完整性 UIPI 拒绝（诚实记录环境边界） | Partial（环境账号限制，单测覆盖） |

## Windows 真机实测捕获并立即修复的 3 项实际缺陷

1. **Session 0 探针格式（提交 `aa273f4f9`）**：真机 `cua-driver.exe 0.87.0 doctor --json` 在 Session 0 下返回 `{ label: "interactive session", status: "warn", message: "running in Session 0 ..." }` 而非 `status: "error"`；已收紧 `evaluateWindowsDoctorOutput` 对 `interactive session` / `Session 0` 探针强制 fail-closed 为 `start_failed` 并真机复验通过。
2. **`list_apps` / `list_windows` 可空字段（提交 `0aa1b757f`）**：真机 `list_apps` 对部分桌面/浏览器应用返回 `bundle_id: null`、`launch_path: null` 导致原 Zod schema 整表解析失败；已升级为 `.nullable().optional()` 并补齐真实 payload 单测。
3. **UWP `ApplicationFrameHost.exe` 托管窗口枚举与像素回退提示（提交 `08f06b5ad`）**：真机 UWP 计算器由 `ApplicationFrameHost.exe` 托管，`list_windows({ app: aumid })` 返回空且后台像素点击报错 `UIA pixel click unavailable ... retry this action with delivery_mode:"foreground"`；已补齐已校验 UWP AUMID 的安全宿主窗口匹配（继续严格封禁直接指定 `ApplicationFrameHost.exe` 及浏览器/终端标题）并扩展 `formatDriverActionError` 覆盖该错误。
