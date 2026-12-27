# bugfix-1200: 聊天输入框左侧图标间距过大且与文字纵向未对齐

## Relations

- Related: `feat-1009-default-emoji-system`、`feat-1158-desktop-display-zoom-and-chat-typography`、`bugfix-697-paste-image-preview`

## 原始报告

> 现在左边这两个图标，我觉得距离太远了，可以紧凑一点。另外它跟右边的文字没对齐，就很别扭。

附图：会话上传截图 `media_1798381218236_49bc3305.png`（主聊天区单行输入框，聚焦态紫框，占位文案「给 禅 发消息…」）。

Agent 解读：用户指出 Web / Desktop 共享聊天输入框（`ChatComposer`）中的两个视觉问题：
1. 左侧「附件（回形针）」与「表情（笑脸）」两个图标之间横向距离过大，显得松散；
2. 左侧两个图标与右侧输入文字（及光标）纵向中心线未对齐（图标明显偏下，文字偏上），整体观感别扭；同时右侧发送按钮与文字、左侧图标三者也未落在同一纵向中线上。

## 现象 / 复现

在 Web 或 macOS/Windows Desktop 客户端打开任意可写聊天会话（主聊天区或右侧话题栏，二者共用 `ChatComposer`）：
- 单行空输入态或单行文本态下，量测截图（2x Retina）中：
  - 外层输入框（`.chat-composer-input`）外边框垂直中心位于 `y = 84.5px`（总高 `111px`，约 `55.5 CSS px`）；
  - 占位文字与光标垂直中心位于 `y = 82.0px`（相对框中心偏上）；
  - 左侧附件图标（`y = 92.5px`）与表情图标（`y = 91.5px`）垂直中心比文字低约 `5 CSS px`；
  - 右侧发送按钮圆心位于 `y = 88.5px`，比文字低约 `3 CSS px`、比左侧图标高约 `2 CSS px`，三组元素各有不同基准线；
  - 左侧附件与表情两个图标水平中心距达 `39.25 CSS px`（可见字形间留白约 `24 CSS px`），表情图标到输入文字起点留白约 `29 CSS px`。

## 根因

1. **水平间距过大**：
   - `.chat-pane-composer-row` 对所有直接子元素统一设置 `gap: 0.4rem`（`6.4px`），而 `.chat-composer-attach`（17px 图标）与 `.chat-composer-emoji-btn`（18px 图标）各自占用 `34px × 34px` 圆形命中区（左右各约 `8px` 内部留白）。
   - `feat-1009`（`83c8f1b57`）新增表情按钮时直接将其并排插入 `.chat-pane-composer-row` 作为独立 flex 子项，未对左侧图标组收紧间距，导致两图标可见字形间距叠加为 `8.5 + 6.4 + 8 ≈ 23px`；表情图标与输入框内文字间距也叠加了 `8 + 6.4 + 12（.chat-pane-composer-input padding-left: 0.75rem）≈ 26.4px`。
2. **纵向基准线分裂（左图标、文字、右发送按钮各自偏位）**：
   - `.chat-pane-composer-input` 与 `.chat-composer-highlight-mirror` 使用 `font-size: 0.9rem`（`14.4px`）、`line-height: 1.5`（`21.6px`）、`padding: 0.5rem 0.75rem`（上下各 `8px`）与 `border: 1px solid transparent`（上下各 `1px`），单行文字中心距离 textarea 顶部为 `9 + 10.8 = 19.8px`。
   - `feat-1158`（`7025c16ce`）为防止 WKWebView 在 `125% / 140%` 分数缩放下出现空输入框伪滚动条，将 `min-height` 设为 `calc(1.5em + 1rem + 4px)`（`41.6px`），叠加 `useComposerHeight` 的 `el.style.height = "${el.scrollHeight + 2}px"` 后，单行 textarea 高度为 `42px`；多余的纵向余量全部落到底部，使首行文字中心距底部达 `42 - 19.8 = 22.2px`（在框内整体偏上）。
   - 与此同时，`.chat-pane-composer-row` 为兼容多行增长设为 `align-items: flex-end`：
     - `.chat-composer-attach` 与 `.chat-composer-emoji-btn` 高 `34px`、无 `margin-bottom`，中心距行底仅 `17px`（比文字低 `5.2px`）；
     - `.chat-pane-composer-send` 高 `32px`、`margin: 3px`，中心距行底 `19px`（比文字低 `3.2px`、比左图标高 `2px`）。

### 原始设计意图与必须保住的不变量

- **`bugfix-697` / 统一 `ChatComposer`**：多行输入（桌面最多 5 行、移动端最多 4 行）随内容自动增高，按钮随行底保持对齐（`flex-end` 语义），单行/多行切换时不抖动。
- **`feat-1009`（默认表情与高亮镜像）**：`.chat-composer-highlight-mirror` 与 `.chat-pane-composer-input` 必须保持完全一致的 `padding`、`border`、`font`、`line-height`、`scrollbar-gutter` 与换行指标，确保 `@mention` 高亮、任务链接和内联小表情叠加不错位；`SlashPicker` / `MentionPicker` / `EmojiPicker` 仍为 `.chat-pane-composer-row` 的直接定位子项（`slash-and-menu-fixes.test.tsx` 显式断言 `.chat-slash-picker` 的父元素为 `.chat-pane-composer-row`）。
- **`feat-1158`（桌面缩放防伪滚动条）**：在 `100% / 125% / 140%` 缩放下，单行空输入框不得重新出现垂直或水平伪滚动条（保留 `overflow-x: hidden` 与足够单行容差）。
- **移动端与触控无障碍**：`@media (max-width: 767px)` 保持输入框与镜像 `font-size: 16px !important`（防 iOS Safari 自动放大），`@media (pointer: coarse)` 保持触控目标尺寸友好且与文字对齐。

## 本次审查安排

| 审查编组 | 必须回答的问题 | 能力 | 验证方法与已有证据 |
|---|---|---|---|
| G1：实现正确性与视觉体验对齐 | 1. 左侧两图标间距是否紧凑自然且命中区可用、不破坏悬浮态与焦点环？<br>2. 左侧两图标、单行输入文字/光标、右侧发送按钮是否对齐同一水平中线，且多行展开后仍与末行协调？<br>3. 是否守住高亮镜像对齐、picker 父容器断言、100%/125%/140% 缩放无伪滚动条及移动端适配不变量？ | `change-code-review` + `frontend-experience-review` | 独立审查者核对 diff、Vitest 回归与 Playwright/Chromium 真实渲染截图及 DOM 几何量测（单行空态、单行含 `@mention`/内联表情态、多行展开态、125%/140% 缩放态与窄屏移动态） |

**关键旅程录屏**: 不录。本次为静态排版与单/多行几何对齐微调，无跨页面或异步流程状态机变化，前后对比截图与 Chromium 实测 DOM 几何数据即可完整覆盖视觉判断。

## 修复

<!-- 待 M1-fix 完成后补填 -->

## 验证

<!-- 待 M1-fix 完成后补填 -->
