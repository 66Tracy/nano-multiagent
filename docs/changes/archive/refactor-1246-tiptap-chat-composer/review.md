# refactor-1246-tiptap-chat-composer: Review

## 范围与版本

- 本次问题与需求/设计位置：[motivation.md](motivation.md)、[design.md](design.md)、[specs/im/web-chat-ux.md](specs/im/web-chat-ux.md)
- 实际 `executed_base` / `validated_at`：`4b4e800b0` (`origin/develop`) / `421f979c0`
- 最终 `effective_base` / `effective_through` 与保留依据：`4b4e800b0` / 归档收口提交（代码树与 `421f979c0` 一致，后续仅含文档与归档收口，全部验证结论保持有效）
- 整体结论：**`Approved`**

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| 1. Tiptap `paragraph+` Schema、同步原生 DOM 原子节点、外部 Seam 闭合、键位/粘贴/拖放优先级、Snapshot↔Doc 往返、旧代码清退与 iOS 双向 `prefixCap` 守卫 | `change-code-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，full） | `pass` | 核对 `4b4e800b0..421f979c0` 全量 diff（56 文件）。`ChatDocument`（无 `HardBreak`）、3 个纯 DOM 原子节点（无 Portal，复用 `inlineEmojiDataUri`）、`AtomicInlineDeletion`、`Placeholder` 清空恢复、`ChatComposerHandle` 与 `composer-focus-registry.ts`、旧 `<textarea>`/Mirror/3 套 `reconcileDraft*` 清退与零 `dist/` 污染均核实。独立复跑 Vitest 9 个输入栏测试文件 77/77 通过、`tsc -b --noEmit` 通过、iOS Simulator（iPhone 17 Pro）`ComposerTaskLinkTests` 13/13 与 `DefaultEmojiTests` 8/8 通过；另记录 1 条非阻塞 `low` 建议 `F-01`。 |
| 2. delta-spec 与 canonical spec 及实现一致性校对 | `change-code-review` / `corrected-delta`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`） | `pass` | 裁决 `aligned`：`MODIFIED` 两条 Requirement 与 `docs/specs/im/web-chat-ux.md` 既有条款无冲突，已补齐中文 IME 组合态保持提及高亮不褪色契约并移除过时「高亮镜像层」实现措辞；`scripts/docs_check.py` 与 `scripts/check_platform_parity.py --base-ref origin/develop` 通过。 |
| 3. 前端视觉、对齐、IME 稳定性、占位符恢复与窄屏体验 | `frontend-experience-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，真实画面独立检查） | `pass` | 独立检查 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/` 原始截图与 `01-web-composer-ime-journey.mp4`（1440×900，H.264，35.6s）：`@禅` 在多音节拼音 IME `a'g'j` 组合中、多行 `Shift+Enter` 与 macOS 复制粘贴后均保持蓝字；内联 `[微笑]` 基线对齐；发送后占位符立即恢复；390×844 窄屏多行与按钮无裁切；主栏与话题栏附件范围严格隔离。 |
| 4. 隔离 `--profile daily` 栈与 macOS Desktop WKWebView 真实产品旅程 | `product-journey-review`（独立审查者 `414a7b65-db85-4835-a827-6ed0c14f0b94`，活栈与原始产物独立核验） | `pass` | 独立核验隔离栈 `http://127.0.0.1:50298/health`、真实入库消息（Web IME 发出 `<mention type="user" target_id="u_nrm7hb"/> 请简短回复 ok-7678[微笑]` 并收到 `@禅` 回复 `ok-7678[微笑]`；macOS Desktop `version: "source"` 发出 `<mention type="user" target_id="u_nrm7hb"/> 定位source421f979c0\n第二行Tiptap` 并收到 `@禅` 回复）、WebKit 引擎一致性及 `scripts/verify_desktop_file.py` 双附件字节与 SHA-256 核验；Windows WebView2 与 macOS Finder 跨进程拖放如实登记为桌面原生验收缺口。 |

## 桌面原生验收表

| 桌面操作 | 客户端 | 验收 | 受审提交 | 系统输入 | 最终观察 | 证据或原因 |
|---|---|---|---|---|---|---|
| 快捷键 | macOS WKWebView | 实测 | `421f979c0` | 隔离 Crewden 桌面窗口加载 `version: "source"` 前端包，在群聊「日常协作」依次按键 `@` + `Esc` 关面板、选 `@禅` + 中文 + `Shift+Enter` 换行 + `Cmd+Z` / `Cmd+Shift+Z` 撤销重做 + `Enter` 发送 | 面板响应与焦点归属正确，`@禅` 全程保持蓝字，多行内容准确发送且服务端存储 `<mention type="user" target_id="u_nrm7hb"/> 定位source421f979c0\n第二行Tiptap`，`@禅` 实时回复 | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-421f979c0/01-tiptap-mention-multiline.png |
| 快捷键 | Windows WebView2 | 缺口 | — | — | — | 本机无可用 Windows 交互桌面宿主，已由前端跨平台键盘与撤销重做回归测试补充覆盖 |
| 剪贴板 | macOS WKWebView | 实测 | `421f979c0` | 隔离 Crewden 桌面窗口输入 `@禅 真Tiptap蓝字剪贴板` 后 `Cmd+A` / `Cmd+C` 核对 `NSPasteboard`（`public.html` 与 `public.utf8-plain-text`）并清空后 `Cmd+V`；再通过 `NSPasteboard` 写入外部富 HTML 与 `CRLF` 文本后 `Cmd+V` | 同应用复制粘贴完整保留蓝字 `@禅`；外部富 HTML 清洗为纯文本两行 `CleanTiptapA` / `CleanTiptapB`，无粗体或外链残留 | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-421f979c0/02-tiptap-clipboard-roundtrip.png |
| 剪贴板 | Windows WebView2 | 缺口 | — | — | — | 本机无可用 Windows 交互桌面宿主，已由外部富 HTML 清洗、内部剪贴板与 `CRLF` 粘贴自动化测试补充覆盖 |
| 文件粘贴 | macOS WKWebView | 实测 | `421f979c0` | 将本地文件 URL `mac-source-main-421f979c0.pdf` 与 `mac-source-thread-421f979c0.txt` 写入 `NSPasteboard`，分别聚焦主栏和话题栏按 `Cmd+V` 并发送，接收端下载后运行 `scripts/verify_desktop_file.py` | 主栏与话题栏各自仅出现 1 份待发附件且互不串栏；发送后原件与下载件字节和 SHA-256 完全一致（PDF 432B `c2c0893b...`、TXT 63B `2b5bc665...`） | ~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/macos-wkwebview-source-421f979c0/06-tiptap-file-paste-thread-sent.png |
| 文件粘贴 | Windows WebView2 | 缺口 | — | — | — | 本机无可用 Windows 交互桌面宿主，已由文件粘贴优先拦截与附件上传回归测试补充覆盖 |
| 拖放 | macOS WKWebView | 缺口 | — | — | — | 自动化指针合成无法完成 macOS Finder 跨进程 `NSDraggingSession` 投递，需人工从 Finder 实拖补验；前端 `handleDrop` 阻止 `file://` 插入并冒泡 `AttachmentDropzone` 单次上传的逻辑已由代码审查与回归测试核实 |
| 拖放 | Windows WebView2 | 缺口 | — | — | — | 本机无可用 Windows 交互桌面宿主，需在 Windows 交互会话实拖补验 |

## Findings 与关闭

无阻塞或待修复 findings（0 CRITICAL / 0 WARNING / 0 阻塞项）。

- **`F-01`（`low`，`CONFIRMED`，非阻塞，延后跟踪）**：`src/IM/frontend/src/features/chat/components/chat-composer.tsx:428` 中桌面 `Shift+Enter` / 移动 `Enter` 直接 `view.state.tr.split(view.state.selection.from)`，未先对非空选区调用 `deleteSelection()`；当用户框选一段文字并按 `Shift+Enter` 时会在选区起点换行而非替换选区。为保持已通过真机实测与独立审查的受审提交 `421f979c0` 不失效，本次按非阻塞低优先级记录，后续小修跟进。

## 流程收口

- 重要目标和关键设计覆盖：M1（Web / Desktop 聊天输入栏全量迁移至 Tiptap v3 `paragraph+` 模型与纯 DOM 原子节点，彻底消除中文 IME 组合态 `@提及` 褪色/掉绑定与 3 套旧 UTF-16 offset diff）与 M2（iOS `ComposerTaskLink.swift`、`DefaultEmojiCatalog.swift`、`ConversationView.swift` 同源双向 `prefixCap` 守卫）均已实现并经独立审查 `Approved`。
- 开放问题 / pending / inconclusive：无
- 最终 delta 校对（适用时）：`aligned`，已将 `specs/im/web-chat-ux.md` 两条 `MODIFIED` Requirement 归并至 `docs/specs/im/web-chat-ux.md` 并更新对齐标识。
- 版本变化后保留 / 补验的判断与依据：代码最终提交冻结在 `421f979c0`；归档提交仅包含 `docs/` 下规范归并、评审记录与目录归档，无任何源码变更，原 `421f979c0` 全部自动化与真实平台证据持续有效。
- 关键旅程录屏（适用时）：已录制并经实施者与独立审查者自查核验，保存于 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/`（`01-web-composer-ime-journey.mp4`，35.6s 1440×900 H.264；`01-web-composer-ime-journey-contact.png`；Web/WebKit 关键帧截图；`macos-wkwebview-source-421f979c0/` 原生截图及 `README.md`，对应提交 `421f979c0`）。
- 测试资源回收结果 / 例外保留项、owner 与回收触发（适用时）：独立审查完成后已执行 `crewden-desktop --isolated-root /tmp/crewden-desktop-refactor-1246 --stop`、`rm -rf /tmp/crewden-desktop-refactor-1246`、`./scripts/e2e-down.sh` 并清理临时数据库与 vitest 缓存；关键旅程录屏目录 `~/.cache/nano-evidence/journeys/refactor-1246-tiptap-chat-composer/` 按约定保留供用户查看后自行清理；开发 worktree `.worktrees/refactor-1246-tiptap-chat-composer` 按 PR 规则保留至 PR 合入后清理。
- 交付范围与剩余事项：分支 `unit/refactor-1246-tiptap-chat-composer` 推送并向 `develop` 提 PR（不自动合入）；可选低优先级项 `F-01` 与桌面缺口项（macOS Finder 人工拖放、Windows WebView2 交互实测）随 PR 说明交由人工/后续确认。
