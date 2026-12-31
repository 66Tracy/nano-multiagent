# bugfix-1270 从节点列表进入详情页时自定义 ACP 引擎行延迟出现

## 原始报告

> 打开「设置 → 节点」进入本机节点详情页，最后那个之前配置的自定义 ACP 引擎（CodeAgent，模式 Auto）很慢才加载出来；等它出现时状态已是「已启用 · 已检测到 · 已发现 17 个模型」。

## 现象 / 复现

在 Desktop 端「设置 → 节点」：

1. 先打开节点列表页（`/settings/nodes`），5 秒内点击本机节点行进入详情页；
2. 详情页立刻渲染出内置引擎行（Crewden 内置引擎 / Codex / Claude Code / Antigravity），但最后那个**已配置的自定义 ACP 引擎行不出现**；同一时刻「你的 Chrome 已连接」卡片、内置引擎的「已检测到 / 已发现 N 个模型」也没有；
3. 大约 10 秒后（下一次后台轮询），自定义 ACP 引擎行才出现。

若在列表页停留超过 5 秒再点进详情，则所有行立刻出现（时快时慢）。

## 根因

1. **列表页只请求轻量状态快照**：节点列表页调用 `useDesktopLocalNode(nodes, { scope: "status" })`，走 `STATUS_ONLY_LOCAL_INSPECT_OPTIONS`（`include_workers=false`、`include_browser=false`），响应里没有 `workers` / `browser` 字段，只有 `worker_runtimes`。
2. **列表与详情共用同一 react-query key**：`["desktop", "local-node", userId]` 同时被节点列表页、节点详情页、onboarding banner、desktop updater 和 local agents 列表使用（`src/IM/frontend/src/desktop/use-desktop-local-node.ts`、`desktop-node-onboarding-banner.tsx`、`use-desktop-updater.ts`、`use-desktop-local-agents.ts`）；全局默认 `staleTime: 5_000`（`src/IM/frontend/src/app/providers.tsx`）。
3. **详情页 mount 命中新鲜缓存时不发 detail 请求**：从列表点进详情时，若离上一次 status-only 刷新不到 5 秒，缓存仍是 fresh，`useQuery` mount 不再 refetch，页面直接用 status-only 快照渲染。
4. **自定义 ACP 行依赖 `workers` 探测数据**：详情页引擎行的渲染列表是 `orderedDesktopRuntimes = [...builtinWorkerRuntimes, ...existingCustomAcpIds]`（`use-desktop-local-node.ts`）。内置引擎来自静态常量 `builtinWorkerRuntimes`，立刻可渲染；自定义 ACP 的 runtime id 由 `workers` 推出（`existingCustomAcpIds = workers.map(w => w.runtime).filter(isCustomAcpWorkerRuntime)`），status-only 快照没有 `workers` → 该行不渲染；同理 `browser` 卡片与内置引擎的探测详情/模型数也缺失。
5. **等下一次轮询补齐**：在线轮询间隔 10 秒（`LOCAL_NODE_ONLINE_POLL_MS`）触发 refetch 时，详情页 hook 的 queryFn 才因 `scope === "detail"` 且 `nextFetchModeRef` 仍为 `"full"` 而发出 detail 请求（`include_workers=true`、`include_browser=true`），`workers` 返回后自定义 ACP 行出现 —— 即用户感知的「很慢才加载出来」。

## 本次审查安排

| 审查编组 | 必须回答的问题 | 能力 | 验证方法与已有证据 |
|---|---|---|---|
| 独立代码审查 | 1. 详情页进入时是否一定能发一次 detail 请求（包括缓存 fresh、后台 status 轮询进行中等时序），且不会重复请求/死循环？ 2. `inspectRequestHasDetail` 标记是否在 status/detail 两种请求与 `mergeDesktopLocalInspect` 合并、`setQueryData` 注入（保存/生命周期/配对）路径下语义正确，不会误伤精简/缺字段的 inspect 响应？ 3. 是否保持原有「后台轮询轻量 status-only 且不丢已加载 workers/browser」的行为与 perf-1223 约定？ 4. 新/改单测是否覆盖根因并在修前失败、修后通过？ | `change-code-review` | 独立审查者核对完整 diff 与上下文代码，复跑 `use-desktop-local-node-scope.test.tsx`、`desktop-local-computer-card.test.tsx`、`runtime-concurrency-guards.test.tsx` 等相关单测与 `npm --prefix src/IM/frontend run build`。 |

**关键旅程录屏**: 不录：缺陷是 Desktop 设置页内本机节点详情的一次前端缓存时序问题；以生产默认 `staleTime: 5s` 下的「列表 → 详情」点击回归用例（修前失败、修后通过）作为证据。

## 修复

- `src/IM/frontend/src/desktop/desktop-api.ts`
  - `inspectDesktopLocalNode()` 给返回快照附 client-only 标记 `inspectRequestHasDetail = includeWorkers === true || includeBrowser === true`，从源头区分「status-only 快照」与「detail 快照」（不必猜测 payload 形状；现有多个调用方共享同一 query key，标记写在这里对谁都成立）。
- `src/IM/frontend/src/desktop/desktop-local-inspect.ts`
  - `ScopedDesktopLocalInspect` 类型新增可选字段 `inspectRequestHasDetail?: boolean`。
- `src/IM/frontend/src/desktop/desktop-local-node-helpers.ts`
  - 新增纯函数 `shouldUpgradeStatusSnapshotToDetail(data)`：仅当快照明确来自 status-only 请求（`inspectRequestHasDetail === false`）、ownership 为 `managed_online`/`managed_stopped` 且仍缺 `workers`/`browser` 时返回 true（防止对精简 mock 响应、未绑定/外部属主节点等场景误触发）。
- `src/IM/frontend/src/desktop/use-desktop-local-node.ts`
  - `queryFn` 的 `requestFullDetail` 分支提前 `return next`（等价重构，便于阅读）。
  - 新增 `detailUpgradeRequestedRef` + `detailUpgradeNeeded` + `useEffect`：仅在 `scope === "detail"`、非 `isFetching`、该 hook 挂载后尚未升级过、且 `shouldUpgradeStatusSnapshotToDetail(rawInspect)` 为真时，把 `nextFetchModeRef` 置回 `"full"` 并 `refetch()` 一次 detail；effect 执行时复查 `detailUpgradeRequestedRef.current`，React StrictMode 下 effect setup 连续执行两次也只发一次 detail（文件保持 800 行上限）。
  - 后台轮询（`nextFetchModeRef === "poll"`）仍是轻量 status-only + `mergeDesktopLocalInspect` 保留已加载的 `workers`/`browser`，未改变既有轮询语义。
- 测试：`src/IM/frontend/src/desktop/use-desktop-local-node-scope.test.tsx`
  - `makeInspectPayload` 支持可选 `customAcp`（带 `acp:codeagent` 探测项与 17 个模型）；提取 `mockDetailFlowFetch` 供两条集成用例共用。
  - 新增用例「列表 → 点击本机节点进入详情」：用生产默认 `staleTime: 5_000` 的 QueryClient，断言 mount 后立即发出 detail 请求（`include_workers=true`、`include_browser=true`）、自定义 ACP 行立即渲染（已发现 17 个模型），且随后的显式/后台轮询仍为 status-only 并保留该行。
  - 新增 StrictMode 用例：同一流程包在 `<StrictMode>` 下只发 1 次 status + 1 次 detail 请求（修复前会因 effect 二次 setup 重复发 detail 共 3 次）。
  - 新增 `shouldUpgradeStatusSnapshotToDetail` 直接单测：覆盖 managed_online/managed_stopped、unbound/takeover_available/foreign_owner、`inspectRequestHasDetail` 为 undefined/true/false、workers/browser 有无组合。

## 多端说明

Platform-Parity-Exempt: 仅修改共享前端中 Desktop 本机节点 inspect 的缓存标记与详情页数据升级逻辑及其单测；不涉及共享契约、IM 服务端或原生协议变更。Desktop macOS 与 Windows 共用同一份前端代码、同一修复生效；Web 浏览器端与 iOS 原生没有该 Desktop 本机节点 inspect 详情页，无需改动。

## 验证

- 修前（仅回退 `use-desktop-local-node.ts` 的升级 effect）：新增用例失败 —— 从列表点进详情后只发出 1 次 status-only inspect（`include_workers=false`），未发 detail 请求，自定义 ACP 行不出现。
- 修后：`use-desktop-local-node-scope.test.tsx`（7 用例）、`desktop-local-computer-card.test.tsx`（7 用例）、`runtime-concurrency-guards.test.tsx`（4 用例）共 18 passed。
- 全量前端单测（`vitest run`）：321 个文件 / 2742 个用例中 320 文件 / 2741 通过；唯一失败为 `web-browser-pairing.test.tsx` 在并发负载下 5000ms 超时（该用例本身耗时约 3.7s，属已知并发超时），隔离复跑 8/8 通过；与本次改动无关。
- 前端 typecheck / 构建：`src/IM/frontend` 下用前端锁定版本 `tsc -b`（5.9.3）通过；`npx vite build` 通过（built in ~21s）。（注：仓库根目录的 pnpm 自带 tsc 6.0.3 会对已存在的前端测试文件 `artifact-utf8-and-pdf-windowing.test.tsx` 报 TS2420，与本次改动无关，CI 用前端目录的 5.9.3。）
- `scripts/docs_check.py` 通过（259 maintained Markdown sources / 77 required routes）；`scripts/check_source_size.py` 阻断 0 份（`use-desktop-local-node.ts` 800 行，≤800）；`scripts/check_platform_parity.py --self-test` 7/7；`scripts/check_change_unit_archived.py` 校验 bugfix-lite 归档通过。
- `git diff`：4 个源码文件 + 1 个测试文件 + 本 change unit 文档。

## 第二轮：独立审查修复

独立审查者 `reviewer1264` 对完整 diff 的结论为 `Issues Found`（无 blocking）：1 个 warning + 3 个 suggestion，处理如下：

1. **Warning（已修复）· React StrictMode dev 下重复发一次 detail 升级请求**：`useEffect` setup 被调用两次时两次都拿到闭包里 `detailUpgradeNeeded === true`，第二次 `refetch()` 以 `cancelRefetch: true` 取消第一次并重发。修复：effect 内复查 `detailUpgradeRequestedRef.current`（`if (!detailUpgradeNeeded || detailUpgradeRequestedRef.current) return;`）；新增 `<StrictMode>` 回归用例（修复前 3 次请求 → 修复后 1 次 status + 1 次 detail）。
2. **Suggestion（已采纳）· 补边界单测**：为 `shouldUpgradeStatusSnapshotToDetail` 增加直接单测（managed/unbound/takeover/foreign、flag undefined/true/false、workers/browser 组合）；另用 `<StrictMode>` 用例覆盖「不重复请求」。
3. **Suggestion（已采纳）· fix.md 内置引擎行数与名称**：按公开仓库 `builtinWorkerRuntimes = ['dsh','codex','claude','antigravity']`，将「5 个内置引擎行（含 CodeAgent CLI）」更正为 4 个内置引擎行，`CodeAgent` 为自定义 ACP 行。
4. **Suggestion（已确认，无需改动）· `inspectRequestHasDetail` 对无参调用的语义**：无参 `inspectDesktopLocalNode()`（`model-proxy-dialog.tsx`，独立 query key、只读字段）会被标 `false`；该字段实际表示「本次调用是否显式请求了 detail」，而详情页升级判定另有 `workers/browser` 字段兜底且该调用方不共用缓存 key，保持现状无功能影响（类型注释已写明）。
