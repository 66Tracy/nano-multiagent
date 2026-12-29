# refactor-1246-tiptap-chat-composer: Review

## 范围与版本

- 本次问题与需求/设计位置：[motivation.md](motivation.md)、[design.md](design.md)、[specs/im/web-chat-ux.md](specs/im/web-chat-ux.md)
- 实际 `executed_base` / `validated_at`：`4b4e800b0` (`origin/develop`) / `622c7e72d`（首轮全量受审 `421f979c0`，随后 `F-01` 补丁与关闭复验 `421f979c0..622c7e72d`）
- 最终 `effective_base` / `effective_through` 与保留依据：`4b4e800b0` / 本次 `review.md` 收口提交（代码树与 `622c7e72d` 一致，后续仅更新归档评审记录，全部验证结论保持有效）
- 整体结论：**`Approved`**

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| 1. Tiptap `paragraph+` Schema、同步原生 DOM 原子节点、外部 Seam 闭合、键位/粘贴/拖放优先级、Snapshot↔Doc 往返、旧代码清退与 iOS 双向 `prefixCap` 守卫 | `change-code-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，full + patch/closure） | `pass` | 全量核对 `4b4e800b0..421f979c0`（56 文件）并复核关闭补丁 `421f979c0..622c7e72d`（`chat-composer.tsx:425-429` 先 `deleteSelection()` 再 `split` + `composer-doc.test.tsx` 双端回归）。独立复跑 Vitest 输入栏测试（9 文件 77/77 及补丁后 `composer-doc.test.tsx` 7/7）、`tsc -b --noEmit`、iOS Simulator（iPhone 17 Pro）`ComposerTaskLinkTests` 13/13 与 `DefaultEmojiTests` 8/8 全通过；零存活 findings。 |
| 2. delta-spec 与 canonical spec 及实现一致性校对 | `change-code-review` / `corrected-delta`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`） | `pass` | 裁决 `aligned`：`MODIFIED` 两条 Requirement 与 `docs/specs/im/web-chat-ux.md` 既有条款无冲突，已补齐中文 IME 组合态保持提及高亮不褪色契约并移除过时「高亮镜像层」实现措辞；`scripts/docs_check.py` 与 `scripts/check_platform_parity.py --base-ref origin/develop` 通过。 |
| 3. 前端视觉、对齐、IME 稳定性、占位符恢复与窄屏体验 | `frontend-experience-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，真实画面独立检查） | `pass` | 独立检查 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/` 原始截图（含 `macos-wkwebview-source-622c7e72d/01..05*.png`）与 `01-web-composer-ime-journey.mp4`（1440×900，H.264，35.6s）：`@禅` 在多音节拼音 IME `a'g'j` 组合中、多行 `Shift+Enter` 与 macOS 复制粘贴后均保持蓝字；框选文字按 `Shift+Enter` 精确替换为换行；内联 `[微笑]` 基线对齐；发送后占位符立即恢复；390×844 窄屏布局整洁。 |
| 4. 隔离 `--profile daily` 栈与 macOS Desktop WKWebView 真实产品旅程 | `product-journey-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，活栈与原始产物独立核验） | `pass` | 独立核验 `622c7e72d` 隔离栈 `http://127.0.0.1:60781/health` 与隔离 `Crewden.app`（`version: "source"`）真实入库消息（`keep \n tail` 选区替换换行、`<mention type="user" target_id="u_l6dqoq"/> 定位622c7e72d\n第二行确认` 及 `@禅` 实时回复），以及 `scripts/verify_desktop_file.py` 双附件字节与 SHA-256 核验；此前 `421f979c0` 的 Chromium 1440×900 / 390×844 IME 录屏与 WebKit 复验同样有效；Windows WebView2 与 macOS Finder 跨进程拖放如实登记为桌面原生验收缺口。 |

## 桌面原生验收表

| 桌面操作 | 客户端 | 验收 | 受审提交 | 系统输入 | 最终观察 | 证据或原因 |
|---|---|---|---|---|---|---|
| 快捷键 | macOS WKWebView | 实测 | `622c7e72d` | 隔离 Crewden 桌面窗口加载 `version: "source"` 前端包，在群聊「日常协作」依次按键框选 `keep DROPME tail` 中 `DROPME` 按 `Shift+Enter` 发送、`@` + `Esc` 关面板、选 `@禅` + 中文 + `Shift+Enter` 换行 + `Cmd+Z` / `Cmd+Shift+Z` 撤销重做 + `Enter` 发送 | 选区按 `Shift+Enter` 先删选区再换行发送 `keep \n tail`；面板与焦点正确，`@禅` 全程保持蓝字并发送 `<mention type="user" target_id="u_l6dqoq"/> 定位622c7e72d\n第二行确认`，`@禅` 实时回复 | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-622c7e72d/01-f01-selection-shift-enter.png |
| 快捷键 | Windows WebView2 | 缺口 | — | — | — | 本机无可用 Windows 交互桌面宿主，已由前端跨平台键盘、选区替换换行与撤销重做回归测试补充覆盖 |
| 剪贴板 | macOS WKWebView | 实测 | `622c7e72d` | 隔离 Crewden 桌面窗口输入 `@禅 剪贴板622c7e72d` 后 `Cmd+A` / `Cmd+C`、删除后 `Cmd+V`；再通过 `NSPasteboard` 写入外部富 HTML 与 `CRLF` 文本后 `Cmd+V` | 同应用复制粘贴完整保留蓝字 `@禅`；外部富 HTML 清洗为纯文本两行 `Clean622A` / `Clean622B`，无粗体或外链残留 | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-622c7e72d/02-clipboard-roundtrip.png |
| 剪贴板 | Windows WebView2 | 缺口 | — | — | — | 本机无可用 Windows 交互桌面宿主，已由外部富 HTML 清洗、内部剪贴板与 `CRLF` 粘贴自动化测试补充覆盖 |
| 文件粘贴 | macOS WKWebView | 实测 | `622c7e72d` | 将本地文件 URL `mac-main-622c7e72d.pdf` 与 `mac-thread-622c7e72d.txt` 写入 `NSPasteboard`，分别聚焦主栏和话题栏按 `Cmd+V` 并发送，接收端下载后运行 `scripts/verify_desktop_file.py` | 主栏与话题栏各自仅出现 1 份待发附件且互不串栏；发送后原件与下载件字节和 SHA-256 完全一致（PDF 393B `de736cb4...`、TXT 37B `029c3d2d...`） | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-622c7e72d/05-file-paste-thread-sent.png |
| 文件粘贴 | Windows WebView2 | 缺口 | — | — | — | 本机无可用 Windows 交互桌面宿主，已由文件粘贴优先拦截与附件上传回归测试补充覆盖 |
| 拖放 | macOS WKWebView | 缺口 | — | — | — | 自动化指针合成无法完成 macOS Finder 跨进程 `NSDraggingSession` 投递，需人工从 Finder 实拖补验；前端 `handleDrop` 阻止 `file://` 插入并冒泡 `AttachmentDropzone` 单次上传的逻辑已由代码审查与回归测试核实 |
| 拖放 | Windows WebView2 | 缺口 | — | — | — | 本机无可用 Windows 交互桌面宿主，需在 Windows 交互会话实拖补验 |

## Findings 与关闭

无存活 findings（0 CRITICAL / 0 WARNING / 0 存活项）。

- **`F-01`（`low`，`CONFIRMED` → `closed`）**：`src/IM/frontend/src/features/chat/components/chat-composer.tsx:425-429` 原先在桌面 `Shift+Enter` / 移动 `Enter` 时未先删除非空选区。
  - **Resolution**：在 `622c7e72d` 改为 `const tr = view.state.tr.deleteSelection(); view.dispatch(tr.split(tr.selection.from).scrollIntoView());`，并在 `composer-doc.test.tsx` 补齐桌面 `Shift+Enter` 与移动 `Enter` 选区替换换行回归测试。
  - **独立关闭依据**：独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94` 核对 `421f979c0..622c7e72d` diff，复跑 `composer-doc.test.tsx`（7/7）与 `tsc -b --noEmit`，并在 `622c7e72d` 活栈与 macOS WKWebView 核实 `keep \n tail` 入库与全套原生证据后确认 **`closed`**。

## 流程收口

- 重要目标和关键设计覆盖：M1（Web / Desktop 聊天输入栏全量迁移至 Tiptap v3 `paragraph+` 模型与纯 DOM 原子节点，彻底消除中文 IME 组合态 `@提及` 褪色/掉绑定与 3 套旧 UTF-16 offset diff）与 M2（iOS `ComposerTaskLink.swift`、`DefaultEmojiCatalog.swift`、`ConversationView.swift` 同源双向 `prefixCap` 守卫）均已实现并经独立审查 `Approved`（含 `F-01` 关闭）。
- 开放问题 / pending / inconclusive：无
- 最终 delta 校对（适用时）：`aligned`，已将 `specs/im/web-chat-ux.md` 两条 `MODIFIED` Requirement 归并至 `docs/specs/im/web-chat-ux.md` 并更新对齐标识为 `refactor-1246`。
- 版本变化后保留 / 补验的判断与依据：代码最终提交冻结在 `622c7e72d`；补丁仅涉及 `chat-composer.tsx:425-429` 换行前删除选区，已补跑单测、类型检查与 `622c7e72d` macOS WKWebView 全部 3 项原生实测并经独立审查关闭；其余 `421f979c0` Web IME 录屏、WebKit 复验与 iOS 21/21 单测持续有效。
- 关键旅程录屏（适用时）：已录制并经实施者与独立审查者自查核验，保存于 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/`（`01-web-composer-ime-journey.mp4`，35.6s 1440×900 H.264；`01-web-composer-ime-journey-contact.png`；Web/WebKit 关键帧截图；`macos-wkwebview-source-622c7e72d/` 原生截图及 `README.md`）。
- 测试资源回收结果 / 例外保留项、owner 与回收触发（适用时）：独立关闭审查完成后已执行 `crewden-desktop --isolated-root /tmp/crewden-desktop-refactor-1246-f01 --stop`、`rm -rf /tmp/crewden-desktop-refactor-1246-f01`、`./scripts/e2e-down.sh` 并清理临时数据库；关键旅程录屏目录 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/` 按约定保留供用户查看后自行清理；开发 worktree `.worktrees/refactor-1246-tiptap-chat-composer` 按 PR 规则保留至 PR 合入后清理。
- 交付范围与剩余事项：分支 `unit/refactor-1246-tiptap-chat-composer` 已推送至 PR #1040（面向 `develop`，不自动合入）；桌面缺口项（macOS Finder 人工拖放、Windows WebView2 交互实测）随验收表与 PR 说明交由人工/后续确认。
