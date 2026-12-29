# refactor-1246-tiptap-chat-composer: Review

## 范围与版本

- 本次问题与需求/设计位置：[motivation.md](motivation.md)、[design.md](design.md)、[specs/im/web-chat-ux.md](specs/im/web-chat-ux.md)
- 实际 `executed_base` / `validated_at`：`4b4e800b0` (`origin/develop`) / `6952c0949`（首轮全量受审 `421f979c0`，随后 `F-01` 关闭补丁 `421f979c0..622c7e72d` 与 Windows `CF_HTML` 剪贴板补丁 `622c7e72d..6952c0949`）
- 最终 `effective_base` / `effective_through` 与保留依据：`4b4e800b0` / 本次 `review.md` 收口提交（代码树与 `6952c0949` 一致，后续仅更新归档评审记录，全部验证结论保持有效）
- 整体结论：**`Approved`**

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| 1. Tiptap `paragraph+` Schema、同步原生 DOM 原子节点、外部 Seam 闭合、键位/粘贴/拖放优先级、Snapshot↔Doc 往返、旧代码清退与 iOS 双向 `prefixCap` 守卫 | `change-code-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，full + 2 轮 patch review） | `pass` | 全量核对 `4b4e800b0..421f979c0`（56 文件），复核 `F-01` 关闭补丁 `421f979c0..622c7e72d` 与 Windows `CF_HTML` 片段切片及块间空白过滤补丁 `622c7e72d..6952c0949`（`composer-doc.ts:547-655` + `composer-doc.test.tsx:348-376`）。独立复跑 `composer-doc.test.tsx` + `composer-mentions.test.tsx`（20/20，含 `composer-doc.test.tsx` 8/8）、`tsc -b --noEmit`、此前全套输入栏 9 文件 77/77 与 iOS Simulator（iPhone 17 Pro）`ComposerTaskLinkTests` 13/13、`DefaultEmojiTests` 8/8 全通过；零存活 findings。 |
| 2. delta-spec 与 canonical spec 及实现一致性校对 | `change-code-review` / `corrected-delta`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`） | `pass` | 裁决 `aligned`：`MODIFIED` 两条 Requirement 与 `docs/specs/im/web-chat-ux.md` 既有条款无冲突，已补齐中文 IME 组合态保持提及高亮不褪色契约并移除过时「高亮镜像层」实现措辞；`scripts/docs_check.py` 与 `scripts/check_platform_parity.py --base-ref origin/develop` 通过。 |
| 3. 前端视觉、对齐、IME 稳定性、占位符恢复与窄屏体验 | `frontend-experience-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，真实画面独立检查） | `pass` | 独立检查 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/` 原始截图（含 `windows-webview2-source-6952c0949/01..07*.png`、`macos-wkwebview-source-6952c0949/01..03*.png`）与 `01-web-composer-ime-journey.mp4`（1440×900，H.264，35.6s）：`@禅` 在多音节拼音 IME `a'g'j` 组合中、多行 `Shift+Enter` 以及 macOS / Windows 复制粘贴后均保持蓝字且无多余前导空行；框选文字按 `Shift+Enter` 精确替换为换行；内联 `[微笑]` 基线对齐；发送后占位符立即恢复；390×844 窄屏布局整洁。 |
| 4. 隔离 `--profile daily` 栈与 macOS WKWebView / Windows 11 WebView2 双端真实产品旅程 | `product-journey-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，原始产物与双端原生截图独立核验） | `pass` | 独立核验 `6952c0949` 真实 Windows 11 WebView2 交互会话（`crewden-desktop.exe`，`version: "source"`）与 macOS WKWebView（`Crewden.app`，`version: "source"`）全套原生实测截图与入库结果：双端 `F-01` 选区换行（`keep \n tail`）、蓝字 `@禅` 剪贴板往返（Windows `CF_HTML` 零前导空行）、外部富 HTML 清洗与主栏 PDF / 话题栏 TXT 附件粘贴及 SHA-256 一致性全部通过；此前 `421f979c0` 与 `622c7e72d` 的隔离 `--profile daily` `@禅` 实时回复、Chromium 1440×900 / 390×844 IME 录屏与 WebKit 复验同样有效；仅跨进程 Finder / Explorer 拖放如实登记为桌面原生验收缺口。 |

## 桌面原生验收表

| 桌面操作 | 客户端 | 验收 | 受审提交 | 系统输入 | 最终观察 | 证据或原因 |
|---|---|---|---|---|---|---|
| 快捷键 | macOS WKWebView | 实测 | `6952c0949` | 隔离 Crewden 桌面窗口加载 `version: "source"` 前端包，在群聊「Mac验收群」按键框选 `keep DROPME tail` 中 `DROPME` 按 `Shift+Enter` 换行并 `Enter` 发送（配合此前 `622c7e72d` 同构 `@` + `Esc`、`@禅` + `Shift+Enter` + `Cmd+Z` / `Cmd+Shift+Z` 实测） | 选区按 `Shift+Enter` 先删选区再换行并发送精确入库内容 `keep \n tail`，无多余空行或残留字符 | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-6952c0949/01-mac-f01-shortcuts.png |
| 快捷键 | Windows WebView2 | 实测 | `6952c0949` | Windows 11 交互桌面会话启动隔离 `crewden-desktop.exe`（`version: "source"`），使用 Win32 `SendInput` 在群聊「Windows验收群」框选 `DROPME` 按 `Shift+Enter` + `Enter`、`@` + `Esc` 关面板、选 `@禅` + 中文 + `Shift+Enter` + `Ctrl+Z` / `Ctrl+Y` 撤销重做 + `Enter` | 选区按 `Shift+Enter` 发送 `keep \n tail`；`Esc` 正确关闭面板；`@禅` 保持蓝字且 `Ctrl+Z` / `Ctrl+Y` 撤销重做后发送 `<mention type="user" target_id="u_j9gbsi"/> 定位win622c7e72d\n第二行Win快捷键` | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/windows-webview2-source-6952c0949/02-win-mention-multiline.png |
| 剪贴板 | macOS WKWebView | 实测 | `6952c0949` | 隔离 Crewden 桌面窗口输入 `@禅 蓝字6952c0949` 后按 `Cmd+A`、`Cmd+C`、`Delete`、`Cmd+V` 并发送（配合此前 `622c7e72d` 同构 `NSPasteboard` 外部富 HTML 与 `CRLF` 清洗实测） | 同应用复制粘贴首行完整保留蓝字 `@禅 蓝字6952c0949` 且无前导空行，发送后入库精确包含 `<mention type="user" target_id="..."/> 蓝字6952c0949` | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-6952c0949/02-mac-clipboard-blue.png |
| 剪贴板 | Windows WebView2 | 实测 | `6952c0949` | Windows 11 隔离 `crewden-desktop.exe` 输入 `@禅 Win蓝字剪贴板` 后 `Ctrl+A` / `Ctrl+C`（写入 Windows `CF_HTML` + `UnicodeText`）、`Backspace`、`Ctrl+V` 并发送；再写入外部 `CF_HTML` 粗体与外链及 `WinClean1\r\nWinClean2` 后 `Ctrl+V` | 同应用 `CF_HTML` 复制粘贴在第一行完整保留蓝字 `@禅 Win蓝字剪贴板` 且零前导空行，入库 `<mention type="user" target_id="u_j9gbsi"/> Win蓝字剪贴板`；外部富 HTML 清洗为纯文本两行 `WinClean1\nWinClean2` | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/windows-webview2-source-6952c0949/03-win-clipboard-blue-roundtrip.png |
| 文件粘贴 | macOS WKWebView | 实测 | `6952c0949` | 将本地文件 URL `mac-main-6952c0949.pdf` 与 `mac-thread-6952c0949.txt` 写入 `NSPasteboard`，分别聚焦主栏和话题栏按 `Cmd+V` 并发送，接收端下载后运行 `scripts/verify_desktop_file.py` | 主栏与话题栏各自仅出现 1 份待发附件且互不串栏，发送后占位符恢复，原件与下载件字节和 SHA-256 完全一致（PDF 349B `53a7776f...`、TXT 34B `ee414f7b...`） | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-6952c0949/03-mac-file-paste-thread-sent.png |
| 文件粘贴 | Windows WebView2 | 实测 | `6952c0949` | 通过 Windows 剪贴板 `CF_HDROP`（`Clipboard.SetFileDropList`）分别将 `win-main-622c7e72d.pdf` 与 `win-thread-622c7e72d.txt` 聚焦主栏和话题栏按 `Ctrl+V` 并发送，接收端下载核验字节与 SHA-256 | 主栏与话题栏各自仅出现 1 份待发附件且互不串栏，发送后占位符恢复，原件与下载件字节和 SHA-256 完全一致（PDF 477B `c26e48ca...`、TXT 52B `b9eb5739...`） | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/windows-webview2-source-6952c0949/07-win-file-paste-thread-sent.png |
| 拖放 | macOS WKWebView | 缺口 | — | — | — | 自动化指针合成无法完成 macOS Finder 跨进程 `NSDraggingSession` 投递，需人工从 Finder 实拖补验；前端 `handleDrop` 阻止 `file://` 插入并冒泡 `AttachmentDropzone` 单次上传的逻辑已由代码审查与回归测试核实 |
| 拖放 | Windows WebView2 | 缺口 | — | — | — | Windows 远程交互会话自动化未模拟 Explorer 跨进程 `IDropSource` / `DoDragDrop` 投递，需人工从资源管理器实拖补验；前端 `handleDrop` 与 `AttachmentDropzone` 逻辑已由代码审查与回归测试核实 |

## Findings 与关闭

无存活 findings（0 CRITICAL / 0 WARNING / 0 存活项）。

- **`F-01`（`low`，`CONFIRMED` → `closed`）**：`src/IM/frontend/src/features/chat/components/chat-composer.tsx:425-429` 原先在桌面 `Shift+Enter` / 移动 `Enter` 时未先删除非空选区。
  - **Resolution**：在 `622c7e72d` 改为 `const tr = view.state.tr.deleteSelection(); view.dispatch(tr.split(tr.selection.from).scrollIntoView());`，并在 `composer-doc.test.tsx` 补齐桌面 `Shift+Enter` 与移动 `Enter` 选区替换换行回归测试。
  - **独立关闭依据**：独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94` 核对 `421f979c0..622c7e72d` diff，复跑测试并在 macOS WKWebView 与 Windows 11 WebView2 双端实测中均确认 `keep \n tail` 精确入库后关闭。
- **Windows 实测发现并即时修复（`6952c0949`）**：Windows WebView2 `Ctrl+C` 写入的 `CF_HTML` 剪贴板带 `<html>\r\n<body>\r\n<!--StartFragment-->...<!--EndFragment-->\r\n</body>\r\n</html>` 包装，`parseCrewdenClipboardHtml` 原先将 `<body>` 与 `<p>` 之间的 `\r\n` 解析为前导空行。
  - **Resolution**：在 `6952c0949` 中于 `composer-doc.ts` 优先截取 `<!--StartFragment-->...<!--EndFragment-->` 并忽略顶层块级节点间的纯格式空白文本节点，补齐 `composer-doc.test.tsx` Windows `CF_HTML` 回归测试，并在真实 Windows 11 WebView2 与 macOS WKWebView 双端复测通过。
  - **独立复核依据**：独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94` 核对 `622c7e72d..6952c0949` diff、复跑 `composer-doc.test.tsx` + `composer-mentions.test.tsx`（20/20）与 `tsc -b --noEmit`、并独立审查 `windows-webview2-source-6952c0949/` 与 `macos-wkwebview-source-6952c0949/` 原始截图，裁决 **`Approved`**。

## 流程收口

- 重要目标和关键设计覆盖：M1（Web / Desktop 聊天输入栏全量迁移至 Tiptap v3 `paragraph+` 模型与纯 DOM 原子节点，彻底消除中文 IME 组合态 `@提及` 褪色/掉绑定与 3 套旧 UTF-16 offset diff，并修复 Windows `CF_HTML` 内部粘贴前导空行）与 M2（iOS `ComposerTaskLink.swift`、`DefaultEmojiCatalog.swift`、`ConversationView.swift` 同源双向 `prefixCap` 守卫）均已实现并经独立审查 `Approved`。
- 开放问题 / pending / inconclusive：无
- 最终 delta 校对（适用时）：`aligned`，已将 `specs/im/web-chat-ux.md` 两条 `MODIFIED` Requirement 归并至 `docs/specs/im/web-chat-ux.md` 并更新对齐标识为 `refactor-1246`。
- 版本变化后保留 / 补验的判断与依据：代码最终提交冻结在 `6952c0949`；`622c7e72d..6952c0949` 仅修改 `composer-doc.ts` 的内部剪贴板 HTML 解析与对应单测，已在 `6952c0949` 补跑单测、类型检查及 macOS WKWebView 与 Windows 11 WebView2 双端全部 3 项原生实测（快捷键、剪贴板、文件粘贴）并经独立审查 `Approved`；此前 `421f979c0` / `622c7e72d` 的 Web IME 录屏、WebKit 复验、隔离 `--profile daily` `@禅` 实时回复与 iOS 21/21 单测持续有效。
- 关键旅程录屏（适用时）：已录制并经实施者与独立审查者自查核验，保存于 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/`（`01-web-composer-ime-journey.mp4`，35.6s 1440×900 H.264；`01-web-composer-ime-journey-contact.png`；Web/WebKit 关键帧截图；`windows-webview2-source-6952c0949/` 与 `macos-wkwebview-source-6952c0949/` 双端原生截图及 `README.md`）。
- 测试资源回收结果 / 例外保留项、owner 与回收触发（适用时）：Windows 远端临时目录 `C:\Temp\crewden-win-1246`、临时计划任务及测试进程已全部清理，远端 `C:\Repos\nano-multiagent` 保持干净未改动；本机 macOS 临时目录 `/tmp/crewden-mac-6952c0949` 与 `cua-driver` 会话已自动回收；关键旅程证据目录 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/` 按约定保留供用户查看后自行清理；开发 worktree `.worktrees/refactor-1246-tiptap-chat-composer` 按 PR 规则保留至 PR 合入后清理。
- 交付范围与剩余事项：分支 `unit/refactor-1246-tiptap-chat-composer` 已更新并推送至 PR #1040（面向 `develop`，不自动合入）；仅跨进程 Finder / Explorer 人工拖放项随验收表与 PR 说明交由人工确认。
