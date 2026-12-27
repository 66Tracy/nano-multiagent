# feat-1207: Review

## 范围与版本

- 本次问题与需求/设计位置：[spec.md](spec.md)、[design.md](design.md)、[design-review.md](design-review.md)、[prototype.html](prototype.html)
- 实际 `executed_base` / `validated_at`：`executed_base = 431ecdaf9d27ff5f34c4780258b245630879248b`（`unit/feat-1202-consumer-settings-ux`），`validated_at = 7a88f654ee6e70811d893afda137b1ee9ee6ed53`（Round 1 初审 `5e4e96a4522ad4826aeb097da154a2fd1d563b12`，Round 2 增量闭环 `7a88f654ee6e70811d893afda137b1ee9ee6ed53`）
- 最终 `effective_base` / `effective_through` 与保留依据：`effective_base = 431ecdaf9d27ff5f34c4780258b245630879248b`，`effective_through = 7a88f654ee6e70811d893afda137b1ee9ee6ed53`（此后仅归集本 `review.md` 纯文档，产品源码与测试零变更）
- 整体结论（`Approved` / `Changes Requested` / `Blocked (Inconclusive)`）：**`Approved`**

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| `Group 1`：真实官方矢量品牌 Logo 字典（59 条矢量路径 100% 源自本地 T3 Code / OpenCode / Crewden 官方源、`useId()` SVG 滤镜隔离、色板契约边界）、节点引擎即时开关状态机/双锁保护/回滚、Desktop 即时更新与 `DesktopLocalSaveBar` 状态解耦、ACP 7 款官方预设去重与密文环境变量不变量、全仓门禁 | `change-code-review` · Independent Stage 4 Code Reviewer (`subagent:d039ef2a-41ed-40a7-af53-5369c82d1020`) · Round 1 `full` + Round 2 `patch` | `pass` | 独立脚本逐条比对 `brand-svg-paths.tsx` 全部 59 条 `<path d>` 与本地上游源 `59/59` 精确匹配（`unmatched = []`）；核实 `(checked, available, restartRequired, isCustom)` 状态矩阵、唯一开启锁止、未验证草稿锁止、`instantRuntimeInFlightRef` 防回闪与三态 `env_updates`；独立运行 `tsc --noEmit`、`check_source_size.py`（阻断 0 份）、`test_web_palette_contract.py` + `test_runtime_dependency_contract.py` + `test_test_naming_and_size_contract.py`（`50 passed`）、`docs-check`、`check_desktop_acceptance.py`（涉及操作 无）及 38 组关联 Vitest 全部通过（另加主 Agent 全量 287 组 2,522 项 Vitest 通过）。 |
| `Group 1`：最终契约层增量校对（`docs/specs/im/agents-nodes.md`、`docs/specs/im/web-chat-ux.md`、`docs/specs/im/desktop-client.md`） | `change-code-review` · Independent Stage 4 Code Reviewer (`subagent:d039ef2a-41ed-40a7-af53-5369c82d1020`) · `corrected-delta` | `no spec delta` | 现行契约规定节点在线引擎热更新、至少保留 1 个有效引擎、未安装/需重启不冒充绿色可用、两阶段零 Token ACP 探测与三态密文环境变量协议，未硬编码旧复选框或空白 CLI 表单；本次即时胶囊开关、官方品牌画廊与真实品牌图标完全对齐现行契约。 |
| `Group 2`：`M1-R1` & `M1-R2` 节点详情页去表单化「AI 执行引擎」即时开关卡片、真实官方品牌 Logo、非矛盾状态胶囊与唯一开启项锁止保护 | `frontend-experience-review` · Independent Stage 4 UX Reviewer (`subagent:3ee372db-ba88-4a2f-967f-9d5af6edde88`) · 实施模式 Round 1 + Round 2 | `pass` | 在隔离 `--profile daily` 活栈（`1280×800` & `900×640`）实测：旧复选框、底部手动保存栏与“未勾选却挂绿底可用”彻底清除；`Crewden 内置引擎`、`Codex`、`Claude Code`、`Antigravity` 展示真实官方矢量图标；仅剩 1 项时锁定并提示 `至少保留 1 项`，拨动 `Codex` 免保存即时热生效并原位浮现 `✓ 已免重启热更新生效`（证据目录 `/Users/czj/.cache/nano-evidence/feat-1207-stage4-ux/` `02`..`05`、`07`）。 |
| `Group 2`：`M1-R3` 独立「AI 安全与隐私把关」守护卡、去内部前缀人性化模型下拉与原位热更新反馈 | `frontend-experience-review` · Independent Stage 4 UX Reviewer (`subagent:3ee372db-ba88-4a2f-967f-9d5af6edde88`) · 实施模式 Round 1 + Round 2 `closure` | `pass` | 双视口实测独立盾牌守护卡片职责边界清晰，下拉选项去前缀展示 `自动跟随默认（gpt-6.2-sol）`、`deepseek-v4-flash` 等，切换模型即时生效并在本卡标题行（`守护中` 旁）原位显示 `✓ 已免重启热更新生效`（`r2-01`、`r2-02`）。 |
| `Group 2`：`M1-R4` 「＋ 连接其他引擎」`2×4` 官方品牌画廊弹窗、一键命令摘要与渐进披露参数表单 | `frontend-experience-review` · Independent Stage 4 UX Reviewer (`subagent:3ee372db-ba88-4a2f-967f-9d5af6edde88`) · 实施模式（Round 2 `retained`） | `pass` | 双视口实测 Step 1 默认展示 `OpenCode`、`Cursor`、`Gemini CLI`、`Kiro`、`Kimi Code`、`Qwen Code`、`GitHub Copilot` 与 `自定义工具 (ACP)` 真实官方矢量卡片，点选预设实时联动命令摘要条，按需平滑展开路径与密文环境变量（`09`、`10a`、`10b`、`11`、`12`、`13`、`14`）。 |
| `Group 2`：`M1-R5` 模型服务页真实品牌图标/对齐服务商下拉、助手设置与新建页 `2×2` 主运行引擎品牌卡片、`WorkerPolicyField` 品牌小图标及双视口零水平溢出 | `frontend-experience-review` · Independent Stage 4 UX Reviewer (`subagent:3ee372db-ba88-4a2f-967f-9d5af6edde88`) · 实施模式 Round 1 + Round 2 `closure` | `pass` | 双视口实测 `/settings/models` 列表、ChatGPT 订阅卡与服务商下拉（含 `Zai` 智谱与 `Opencode`）全部渲染真实官方品牌图标且文字紧贴图标 `8px` 左对齐；`/settings/agents/daily-zen?view=config` 与 `/settings/agents/new` 的 `2×2` 品牌主引擎卡片与 `WorkerPolicyField` 去前缀摘要协调一致，双视口 `scrollWidth === innerWidth` 零横向溢出（`15`、`25`、`r2-03`..`r2-12`、`r2-metrics.json`）。 |

### 五端关键场景复核

| 场景/端 | 判断 | 测试 | 理由 |
|---|---|---|---|
| creation/iOS | retained | `src/IM/ios/Tests/AssistantCreationRecoveryTests.swift` | 本单仅重塑 Web/Desktop 共享节点执行引擎卡片、ACP 接入弹窗、模型服务品牌徽标与 `AgentModelField` 主运行引擎 `2×2` 卡片控件，零后端协议或 `/im/v1/agents` 创建契约改动；iOS 原生助手创建与引擎选择交互保持不变，已核对 `AssistantCreationRecoveryTests`。 |

## Findings 与关闭

- **`UX-1`**（`src/IM/frontend/src/features/settings/models/models.css` & `shared/brand-logo.tsx` · `CONFIRMED` · Blocking `M1-R5`）：Round 1 `5e4e96a45` 在 `ModelSelect` 接入品牌图标后沿用旧 `.model-select-item { justify-content: space-between }`，导致未选中行文字被推至最右侧形成 ~600px 空白断层、选中行文字居中跳位，且内置目录中的 `zai`（智谱）与 `opencode` 未命中品牌图标。**Resolution**（`7a88f654e`）：改为 `justify-content: flex-start; gap: 8px` + `.model-select-check { margin-left: auto }`，并在 `resolveProviderBrand` 补充 `zai`/`z.ai` → `zhipuai` 与 `opencode` → `opencode` 及单测。**独立关闭依据**：`Group 1` Round 2 `patch` 与 `Group 2` Round 2 活栈双视口实测（`r2-03`..`r2-06`、`r2-metrics.json`）核实关闭（`closed` @ `7a88f654e`）。
- **`UX-2`**（`src/IM/frontend/src/features/settings/agents/agent-model-field.tsx` & `agent-settings.css` · `CONFIRMED` · Blocking `M1-R5`）：Round 1 `5e4e96a45` 中隐藏兼容控件 `<select id="main-runtime" class="im-input im-sr-only-select">` 受 `.im-input { width: 100% }` 与静态父容器影响产生宽度逃逸，引发 `/settings/agents/:id?view=config` 与 `/settings/agents/new` 整页横向滚动溢出。**Resolution**（`7a88f654e`）：移除 `#main-runtime` 上的 `im-input` class，为 `.im-agent-field:has(> .im-sr-only-select)` 加 `position: relative` 并强制 `1px × 1px` 裁剪。**独立关闭依据**：`Group 1` Round 2 `patch` 与 `Group 2` Round 2 双视口测量确认 `scrollWidth === innerWidth`、`scrollX === 0`（`closed` @ `7a88f654e`）。
- **`UX-3`**（`src/IM/frontend/src/features/settings/agents/worker-policy-field.tsx` · `CONFIRMED` · Non-blocking Polish）：Round 1 `WorkerPolicyField` 展开后默认模型摘要仍显示 `codexOAuth:gpt-6.2-sol` 内部路由前缀。**Resolution**（`7a88f654e`）：对展示侧 `shownCatalogDefault` 应用 `humanizeModelLabel`。**独立关闭依据**：`Group 2` Round 2 截图 `r2-09`、`r2-10` 确认去前缀一致（`closed` @ `7a88f654e`）。
- **`UX-4`**（`src/IM/frontend/src/features/settings/nodes/node-runtime-guardrail-block.tsx` & `node-runtime-settings-section.tsx` · `CONFIRMED` · Non-blocking Polish）：Round 1 切换独立「AI 安全与隐私把关」模型时热生效胶囊仅出现在上方执行引擎卡片头部。**Resolution**（`7a88f654e`）：新增 `syncTarget` 分流与 `NodeRuntimeGuardrailBlock` 原位 `guardrail-sync-status` 状态胶囊。**独立关闭依据**：`Group 2` Round 2 截图 `r2-01`、`r2-02` 确认原位显示且上方卡片不误闪（`closed` @ `7a88f654e`）。
- 当前无存活 findings。

## 流程收口

- 重要目标和关键设计覆盖：[spec.md](spec.md) 全部 4 项 Requirement / 9 个 Scenario、[design.md](design.md) 全部关键设计决策、原型 `must-match` 与 `M1` 退出标准（`M1-R1`..`M1-R5`、`M1-W1`..`M1-W4`）均已兑现并通过独立审查闭环。
- 开放问题 / pending / inconclusive：无
- 最终 delta 校对（适用时）：`no spec delta`（经 `Group 1` 独立核对 `docs/specs/im/agents-nodes.md`、`docs/specs/im/web-chat-ux.md`、`docs/specs/im/desktop-client.md` 确认）。
- 版本变化后保留 / 补验的判断与依据：`5e4e96a45..7a88f654e` 仅修改 9 个前端样式/组件与单测文件；`Group 1` 对该 patch 完成了独立代码复审，`Group 2` 在活栈双视口复验关闭了 `[UX-1]`..`[UX-4]`，未触及的 `CustomAcpWorkerModal` 画廊保留 Round 1 实测通过结论。
- 关键旅程录屏（适用时）：已按 `1280×800` 真实隔离运行环境录制并逐帧自检，原件保存于 `/Users/czj/.cache/nano-evidence/journeys/feat-1207-engine-brand-ux/01-engine-brand-ux-journey.mp4`（时长 `0:22`，`1x` 原速连续单镜头，受审版本 `7a88f654ee6e70811d893afda137b1ee9ee6ed53`，章节说明与关键帧拼图见 `/Users/czj/.cache/nano-evidence/journeys/feat-1207-engine-brand-ux/README.md`）。
- 测试资源回收结果 / 例外保留项、owner 与回收触发（适用时）：已在全部独立审查、对比截图与录屏结束后执行 `./scripts/e2e-down.sh --wt /Users/czj/Repos/nano-multiagent/.worktrees/feat-1207-engine-brand-ux` 停止隔离 `im-server` 与 `gateway` 进程并清理临时运行态文件；叠栈开发 worktree `.worktrees/feat-1207-engine-brand-ux`、`.worktrees/feat-1202-consumer-settings-ux` 与 `.worktrees/feat-1188-calm-commercial-palette` 按规范保留供用户审阅与后续合入。
- 交付范围与剩余事项：遵照用户指示，在用户确认整体视觉与交互满意前暂不合入 `develop`；本 unit 保持 active 状态提交于 `unit/feat-1207-engine-brand-ux`（stacked on `unit/feat-1202-consumer-settings-ux` → Draft PR #984 `unit/feat-1188-calm-commercial-palette`），并同步更新全站双栏对比文档供用户审阅。
