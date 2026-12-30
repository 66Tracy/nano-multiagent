import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  builtinWorkerRuntimes,
  compareWorkerRuntimes,
  isCustomAcpWorkerRuntime,
  type CustomAcpWorkerRuntime,
  type CustomAcpWorkerUpsertInput,
  type WorkerRuntime,
  type WorkerRuntimeCatalogItem,
} from "@nano/product-contracts/worker-runtimes";
import { RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useDesktopUnsavedForm } from "../../../desktop/use-desktop-unsaved-form";
import { useTranslation } from "../../../i18n";
import {
  AgentConfigRequestError,
  deleteNodeAcpWorker,
  getAgentConfigRequestDetail,
  getAgentConfigRequestStatus,
  getNodeCapabilities,
  normalizeModelOptions,
  probeNodeAcpWorker,
  refreshNodeWorkers,
  updateNodeRuntimeSettings,
  upsertNodeAcpWorker,
} from "../agents/im-agent-config-api";
import { RuntimeBrandTile } from "../shared/brand-logo";
import { CustomAcpWorkerModal } from "./custom-acp-worker-modal";
import { NodeRuntimeGuardrailBlock } from "./node-runtime-guardrail-block";
import {
  consumerRuntimeDisplayName,
  formatCleanEngineDefaultModel,
  resolveNodeEngineStatusPill,
} from "./node-runtime-status";
import { NodeIcon } from "./node-surface";
import "./node-runtime-settings-section.css";

interface NodeRuntimeSettingsSectionProps {
  nodeId: string;
  canManage: boolean;
  offline: boolean;
  returnTo?: string;
}

function formatAcpInUseByMainAgentError(detail: string, zh: boolean): string {
  const match = detail.match(/used as main_runtime by:\s*(.+?)\.\s*Switch/i);
  const agents = match?.[1]?.trim();
  if (agents) {
    return zh
      ? `该外部引擎正被以下助手用作主运行引擎，无法删除：${agents}。请先将这些助手切换为其他主运行引擎后再删除。`
      : `This external engine is used as main runtime by: ${agents}. Switch those assistants to another main runtime first.`;
  }
  return zh
    ? "该外部引擎正被该节点上的助手用作主运行引擎，请先切换那些助手的主运行引擎后再删除。"
    : detail || "This external engine is currently used as main runtime by an assistant. Switch that assistant first.";
}

function localizeNodeRuntimeError(err: unknown, zh: boolean, fallbackZh: string, fallbackEn: string): string {
  const code = err instanceof AgentConfigRequestError ? err.code : null;
  const status = err instanceof AgentConfigRequestError ? err.status : null;
  const detail = err instanceof AgentConfigRequestError ? getAgentConfigRequestDetail(err) : "";
  if (code === "acp_worker_in_use_by_main_agent") {
    return formatAcpInUseByMainAgentError(detail, zh);
  }
  if (code === "cannot_delete_last_enabled_runtime") {
    return zh
      ? "至少需要保留 1 个已开启的 AI 执行引擎；请先启用其他引擎后再删除此条目。"
      : "Cannot delete the only enabled AI engine. Enable another engine first.";
  }
  if (code === "acp_worker_not_found") {
    return zh
      ? "该外部引擎在节点上已不存在，请刷新查看最新列表。"
      : "This external engine no longer exists on the node.";
  }
  if (code === "node_updating" || status === 409) {
    return zh
      ? "节点正在升级切换中，请等待恢复在线后再试。"
      : "This node is currently updating; please try again once it is ready.";
  }
  if (code === "node_offline" || status === 503) {
    return zh
      ? "节点当前离线或未连接，恢复在线后可重试。"
      : "This node is currently offline; reconnect and try again.";
  }
  if (code === "unregistered_approval_model" || detail.includes("tool_approval_model is not registered")) {
    return zh
      ? "所选安全审核模型尚未在该节点注册，请切换为已注册模型或默认跟随。"
      : "The selected safety review model is not registered on this node.";
  }
  if (code === "invalid_worker_runtimes") {
    return zh
      ? "至少需要保留 1 个有效的 AI 执行引擎。"
      : "Keep at least one valid AI execution engine enabled.";
  }
  if (code === "runtime_settings_timeout" || code === "acp_worker_timeout" || status === 504) {
    return zh
      ? "节点响应超时，状态已自动回退，请稍后重试。"
      : "Request timed out while contacting this node. State has been restored; please retry.";
  }
  return detail || (zh ? fallbackZh : fallbackEn);
}

function isUncertainRuntimeSaveError(err: unknown): boolean {
  const status = getAgentConfigRequestStatus(err);
  const code = err instanceof AgentConfigRequestError ? err.code : null;
  if (code === "runtime_settings_timeout" || status === 408 || status === 504) return true;
  if (status !== null) return false;
  // Plain Error messages containing an explicit 4xx/5xx status (other than 408/504) indicate server rejection.
  if (err instanceof Error) {
    const match = err.message.match(/\b([45]\d{2})\b/);
    if (match) {
      const parsed = Number(match[1]);
      return parsed === 408 || parsed === 504;
    }
  }
  // No HTTP status (TypeError: Failed to fetch, aborted response, lost receipt): server may have already committed.
  return true;
}

interface InstantPatchVars {
  target: "engines" | "guardrail";
  workerRuntimes?: WorkerRuntime[];
  approvalModel?: string;
  prevRuntimes: WorkerRuntime[];
  prevApproval: string;
}

/** Online node-level connected-app experience for AI execution engines, external ACP tools, and safety guardrail. */
export function NodeRuntimeSettingsSection({
  nodeId,
  canManage,
  offline,
  returnTo,
}: NodeRuntimeSettingsSectionProps) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const text = (cn: string, en: string) => (zh ? cn : en);
  const queryClient = useQueryClient();

  const capabilitiesQuery = useQuery({
    queryKey: ["settings", "node-capabilities", nodeId],
    queryFn: () => getNodeCapabilities(nodeId),
    enabled: canManage,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const catalog: WorkerRuntimeCatalogItem[] = useMemo(
    () => (Array.isArray(capabilitiesQuery.data?.worker_runtimes) ? capabilitiesQuery.data.worker_runtimes : []),
    [capabilitiesQuery.data?.worker_runtimes],
  );
  const orderedRuntimes = useMemo<WorkerRuntime[]>(() => {
    const customIds = catalog
      .map((item) => item.runtime)
      .filter((rt) => isCustomAcpWorkerRuntime(rt));
    return Array.from(new Set<WorkerRuntime>([...builtinWorkerRuntimes, ...customIds])).sort(compareWorkerRuntimes);
  }, [catalog]);
  const existingCustomIds = useMemo(
    () => catalog.map((item) => item.runtime).filter((rt) => isCustomAcpWorkerRuntime(rt)),
    [catalog],
  );
  const models = useMemo(
    () => (capabilitiesQuery.data ? normalizeModelOptions(capabilitiesQuery.data) : []),
    [capabilitiesQuery.data],
  );
  const serverEnabledRuntimes = useMemo<WorkerRuntime[]>(() => {
    const enabled = catalog.filter((item) => item.enabled).map((item) => item.runtime);
    return enabled.length > 0 ? Array.from(new Set(enabled)).sort(compareWorkerRuntimes) : ["dsh"];
  }, [catalog]);
  const serverApprovalModel = capabilitiesQuery.data?.tool_approval_model ?? "";

  const [selectedRuntimes, setSelectedRuntimes] = useState<WorkerRuntime[]>(["dsh"]);
  const [approvalModel, setApprovalModel] = useState<string>("");
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncTarget, setSyncTarget] = useState<"engines" | "guardrail">("engines");
  const [engineSaveError, setEngineSaveError] = useState<string | null>(null);
  const [engineResultUncertain, setEngineResultUncertain] = useState(false);
  const [guardrailSaveError, setGuardrailSaveError] = useState<string | null>(null);
  const [guardrailResultUncertain, setGuardrailResultUncertain] = useState(false);
  const [failedGuardrailTarget, setFailedGuardrailTarget] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const [acpModalOpen, setAcpModalOpen] = useState(false);
  const [editingAcpItem, setEditingAcpItem] = useState<WorkerRuntimeCatalogItem | null>(null);
  const [acpModalError, setAcpModalError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<CustomAcpWorkerRuntime | null>(null);

  useEffect(() => {
    setSyncNotice(null);
    setEngineSaveError(null);
    setEngineResultUncertain(false);
    setGuardrailSaveError(null);
    setGuardrailResultUncertain(false);
    setFailedGuardrailTarget(null);
    setRefreshError(null);
    setConfirmDeleteId(null);
    setAcpModalOpen(false);
    setEditingAcpItem(null);
    setAcpModalError(null);
  }, [nodeId]);

  const formatGuardrailActiveName = (raw: string): string => {
    if (!raw) {
      const defRaw = capabilitiesQuery.data?.platform_default_model;
      if (!defRaw) return text("节点默认模型", "node default model");
      const matched = models.find((m) => m.name === defRaw);
      return (
        formatCleanEngineDefaultModel(defRaw, matched?.display_name || capabilitiesQuery.data?.guardrail?.model_display_name) ||
        defRaw
      );
    }
    const matched = models.find((m) => m.name === raw);
    return formatCleanEngineDefaultModel(raw, matched?.display_name) || raw;
  };

  const saveMutation = useMutation({
    mutationFn: ({ target, workerRuntimes, approvalModel: nextApproval }: InstantPatchVars) =>
      updateNodeRuntimeSettings(
        nodeId,
        target === "engines"
          ? { worker_runtimes: workerRuntimes }
          : { tool_approval_model: nextApproval && nextApproval.trim() ? nextApproval.trim() : null },
      ),
    onSuccess: (res, vars) => {
      if (vars.target === "guardrail") {
        setGuardrailSaveError(null);
        setGuardrailResultUncertain(false);
        setFailedGuardrailTarget(null);
      } else {
        setEngineSaveError(null);
        setEngineResultUncertain(false);
      }
      setSyncNotice(text("已生效", "Applied"));
      const nextEnabled = res.worker_runtimes
        .filter((item) => item.enabled)
        .map((item) => item.runtime)
        .sort(compareWorkerRuntimes);
      if (nextEnabled.length > 0) setSelectedRuntimes(nextEnabled);
      setApprovalModel(res.tool_approval_model ?? "");
      queryClient.setQueryData(
        ["settings", "node-capabilities", nodeId],
        (prev: Record<string, unknown> | undefined) =>
          prev
            ? {
                ...prev,
                worker_runtimes: res.worker_runtimes,
                tool_approval_model: res.tool_approval_model,
                ...(res.guardrail !== undefined ? { guardrail: res.guardrail } : {}),
              }
            : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ["settings", "agents"] });
      void queryClient.invalidateQueries({ queryKey: ["settings", "nodes", nodeId, "create-state"] });
      void queryClient.invalidateQueries({ queryKey: ["onboarding"] });
    },
    onError: (err, vars) => {
      setSyncNotice(null);
      const uncertain = isUncertainRuntimeSaveError(err);

      if (uncertain) {
        // Response receipt was lost or timed out; do not claim the change failed or overwrite the other field.
        if (vars.target === "guardrail") {
          setFailedGuardrailTarget(vars.approvalModel ?? "");
          setGuardrailResultUncertain(true);
          setGuardrailSaveError(
            text(
              "网络响应中断，修改结果待确认，正在回读节点最新状态…",
              "Response interrupted; checking latest node status to confirm…",
            ),
          );
        } else {
          setEngineResultUncertain(true);
          setEngineSaveError(
            text(
              "网络响应中断，开关结果待确认，正在回读节点最新状态…",
              "Response interrupted; checking latest node status to confirm…",
            ),
          );
        }
        void capabilitiesQuery.refetch().then((refreshed) => {
          if (refreshed.isError || !refreshed.data) {
            if (vars.target === "guardrail") {
              setGuardrailSaveError(
                text(
                  "修改结果待确认，暂时无法读取节点当前状态。请重新核对或重试。",
                  "Result pending confirmation; unable to read node status. Recheck or retry.",
                ),
              );
            } else {
              setEngineSaveError(
                text(
                  "开关结果待确认，暂时无法读取节点当前状态。请重新核对或稍后重试。",
                  "Result pending confirmation; unable to read node status. Recheck or retry.",
                ),
              );
            }
            return;
          }
          if (vars.target === "guardrail") {
            const actualApproval = refreshed.data.tool_approval_model ?? "";
            const requestedApproval = (vars.approvalModel ?? "").trim();
            setApprovalModel(actualApproval);
            if (actualApproval === requestedApproval) {
              setGuardrailSaveError(null);
              setGuardrailResultUncertain(false);
              setFailedGuardrailTarget(null);
              setSyncTarget("guardrail");
              setSyncNotice(text("已生效", "Applied"));
            } else {
              const activeLabel = formatGuardrailActiveName(actualApproval);
              setGuardrailResultUncertain(false);
              setGuardrailSaveError(
                text(
                  `未切换，仍使用 ${activeLabel}。请检查节点连接后重试。`,
                  `Not switched; still using ${activeLabel}. Check node connection and retry.`,
                ),
              );
            }
          } else {
            const actualRuntimes = (refreshed.data.worker_runtimes ?? [])
              .filter((item) => item.enabled)
              .map((item) => item.runtime)
              .sort(compareWorkerRuntimes);
            if (actualRuntimes.length > 0) setSelectedRuntimes(actualRuntimes);
            const requestedRuntimes = [...(vars.workerRuntimes ?? [])].sort(compareWorkerRuntimes);
            const matched =
              actualRuntimes.length === requestedRuntimes.length &&
              actualRuntimes.every((rt, i) => rt === requestedRuntimes[i]);
            setEngineResultUncertain(false);
            if (matched) {
              setEngineSaveError(null);
              setSyncTarget("engines");
              setSyncNotice(text("已生效", "Applied"));
            } else {
              setEngineSaveError(
                localizeNodeRuntimeError(
                  err,
                  zh,
                  "同步节点运行设置失败，已恢复原状态。",
                  "Failed to sync runtime settings; previous state restored.",
                ),
              );
            }
          }
        });
        return;
      }

      // Definite server rejection: revert ONLY the field that was mutated.
      if (vars.target === "guardrail") {
        setApprovalModel(vars.prevApproval);
        const activeLabel = formatGuardrailActiveName(vars.prevApproval);
        setFailedGuardrailTarget(vars.approvalModel ?? "");
        setGuardrailResultUncertain(false);
        setGuardrailSaveError(
          text(
            `未切换，仍使用 ${activeLabel}。请检查节点连接后重试。`,
            `Not switched; still using ${activeLabel}. Check node connection and retry.`,
          ),
        );
      } else {
        setSelectedRuntimes(vars.prevRuntimes);
        setEngineResultUncertain(false);
        setEngineSaveError(
          localizeNodeRuntimeError(err, zh, "同步节点运行设置失败，已恢复原状态。", "Failed to sync runtime settings; previous state restored."),
        );
      }
    },
  });

  useEffect(() => {
    if (!capabilitiesQuery.data || saveMutation.isPending) return;
    setSelectedRuntimes(serverEnabledRuntimes);
    setApprovalModel(serverApprovalModel);
  }, [capabilitiesQuery.data, saveMutation.isPending, serverApprovalModel, serverEnabledRuntimes]);

  const refreshMutation = useMutation({
    mutationFn: () => refreshNodeWorkers(nodeId),
    onSuccess: (res) => {
      setRefreshError(null);
      setSyncTarget("engines");
      setSyncNotice(text("已刷新可用模型", "Refreshed available models"));
      queryClient.setQueryData(
        ["settings", "node-capabilities", nodeId],
        (prev: Record<string, unknown> | undefined) =>
          prev ? { ...prev, worker_runtimes: res.worker_runtimes } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ["settings", "agents"] });
      void queryClient.invalidateQueries({ queryKey: ["settings", "nodes", nodeId, "create-state"] });
    },
    onError: (err) => {
      setSyncNotice(null);
      setRefreshError(
        localizeNodeRuntimeError(err, zh, "刷新节点可用模型失败，请稍后重试。", "Failed to refresh worker models."),
      );
    },
  });

  const upsertAcpMutation = useMutation({
    mutationFn: ({ runtimeId, payload }: { runtimeId: CustomAcpWorkerRuntime; payload: CustomAcpWorkerUpsertInput }) =>
      upsertNodeAcpWorker(nodeId, runtimeId, payload),
    onSuccess: (res, variables) => {
      setAcpModalError(null);
      setEngineSaveError(null);
      const prevEditing = editingAcpItem?.runtime === variables.runtimeId ? editingAcpItem : null;
      const isRenameOnly = Boolean(
        prevEditing?.acp &&
          variables.payload.display_name !== (prevEditing.display_name ?? prevEditing.runtime.slice(4)) &&
          variables.payload.command === prevEditing.acp.command &&
          variables.payload.args.length === prevEditing.acp.args.length &&
          variables.payload.args.every((arg, index) => arg === prevEditing.acp!.args[index]) &&
          (variables.payload.mode ?? null) === (prevEditing.acp.mode ?? null) &&
          !(variables.payload.env_updates && variables.payload.env_updates.length > 0),
      );
      setEditingAcpItem((prev) => (prev?.runtime === variables.runtimeId ? res.catalog_item : prev));
      if (isRenameOnly) {
        setSyncTarget("engines");
        setSyncNotice(
          text(
            `已更新「${res.catalog_item.display_name ?? variables.runtimeId}」的显示名称。`,
            `Updated display name for "${res.catalog_item.display_name ?? variables.runtimeId}".`,
          ),
        );
      } else if (res.catalog_item.available || variables.payload.skip_probe) {
        setSyncTarget("engines");
        setSyncNotice(
          res.catalog_item.available
            ? text(
                `已连接「${res.catalog_item.display_name ?? variables.runtimeId}」`,
                `Connected "${res.catalog_item.display_name ?? variables.runtimeId}"`,
              )
            : text(
                `已暂存「${res.catalog_item.display_name ?? variables.runtimeId}」草稿`,
                `Saved draft for "${res.catalog_item.display_name ?? variables.runtimeId}"`,
              ),
        );
      } else {
        setSyncTarget("engines");
        setSyncNotice(
          text(
            `已更新「${res.catalog_item.display_name ?? variables.runtimeId}」的显示名称。`,
            `Updated display name for "${res.catalog_item.display_name ?? variables.runtimeId}".`,
          ),
        );
      }
      setSelectedRuntimes((prev) =>
        res.catalog_item.enabled
          ? Array.from(new Set<WorkerRuntime>([...prev, variables.runtimeId])).sort(compareWorkerRuntimes)
          : prev.filter((rt) => rt !== variables.runtimeId),
      );
      queryClient.setQueryData(
        ["settings", "node-capabilities", nodeId],
        (prev: Record<string, unknown> | undefined) =>
          prev ? { ...prev, worker_runtimes: res.worker_runtimes } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ["settings", "agents"] });
      void queryClient.invalidateQueries({ queryKey: ["settings", "nodes", nodeId, "create-state"] });
      void queryClient.invalidateQueries({ queryKey: ["onboarding"] });
    },
    onError: (err) => {
      setAcpModalError(
        localizeNodeRuntimeError(err, zh, "保存外部引擎失败，请检查配置后重试。", "Failed to save external engine."),
      );
    },
  });

  const deleteAcpMutation = useMutation({
    mutationFn: (runtimeId: CustomAcpWorkerRuntime) => deleteNodeAcpWorker(nodeId, runtimeId),
    onSuccess: (res, runtimeId) => {
      setConfirmDeleteId(null);
      setEngineSaveError(null);
      setSyncTarget("engines");
      setSyncNotice(text("已移除外部引擎", "Removed external engine"));
      setSelectedRuntimes((prev) => prev.filter((rt) => rt !== runtimeId));
      queryClient.setQueryData(
        ["settings", "node-capabilities", nodeId],
        (prev: Record<string, unknown> | undefined) =>
          prev ? { ...prev, worker_runtimes: res.worker_runtimes } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ["settings", "agents"] });
      void queryClient.invalidateQueries({ queryKey: ["settings", "nodes", nodeId, "create-state"] });
      void queryClient.invalidateQueries({ queryKey: ["onboarding"] });
    },
    onError: (err) => {
      setConfirmDeleteId(null);
      setSyncNotice(null);
      setEngineSaveError(
        localizeNodeRuntimeError(err, zh, "删除外部引擎失败，请稍后重试。", "Failed to delete external engine."),
      );
    },
  });

  function handleToggleRuntime(rt: WorkerRuntime) {
    const isChecked = selectedRuntimes.includes(rt);
    if (isChecked && selectedRuntimes.length <= 1) return;
    const nextRuntimes = isChecked
      ? selectedRuntimes.filter((item) => item !== rt)
      : Array.from(new Set<WorkerRuntime>([...selectedRuntimes, rt])).sort(compareWorkerRuntimes);
    const prevRuntimes = selectedRuntimes;
    const prevApproval = approvalModel;
    setEngineSaveError(null);
    setEngineResultUncertain(false);
    setSyncTarget("engines");
    setSelectedRuntimes(nextRuntimes);
    saveMutation.mutate({
      target: "engines",
      workerRuntimes: nextRuntimes,
      prevRuntimes,
      prevApproval,
    });
  }

  function handleChangeApprovalModel(nextApproval: string) {
    if (nextApproval === approvalModel && failedGuardrailTarget !== nextApproval) return;
    const prevRuntimes = selectedRuntimes;
    const prevApproval = approvalModel;
    setGuardrailSaveError(null);
    setGuardrailResultUncertain(false);
    setSyncTarget("guardrail");
    setApprovalModel(nextApproval);
    saveMutation.mutate({
      target: "guardrail",
      approvalModel: nextApproval,
      prevRuntimes,
      prevApproval,
    });
  }

  const catalogByRuntime = useMemo(
    () => new Map<WorkerRuntime, WorkerRuntimeCatalogItem>(catalog.map((item) => [item.runtime, item])),
    [catalog],
  );

  const approvalOutOfCatalog = Boolean(approvalModel) && !models.some((m) => m.name === approvalModel);
  const busy = saveMutation.isPending || upsertAcpMutation.isPending || deleteAcpMutation.isPending;
  useDesktopUnsavedForm(busy);
  const effectiveReturnTo = returnTo ?? `/settings/nodes/${encodeURIComponent(nodeId)}`;

  return (
    <div className="node-runtime-stack" id="runtime-settings" data-testid="node-runtime-settings">
      <section className="nodes-card node-runtime-card" data-testid="node-runtime-engines-card">
        <div className="nodes-card-head">
          <div>
            <div className="node-runtime-head-title-row">
              <h2 className="nodes-card-title">{text("AI 执行引擎", "AI execution engines")}</h2>
              {canManage && capabilitiesQuery.data && syncTarget === "engines" && (
                saveMutation.isPending ? (
                  <span className="nodes-chip local" role="status">
                    {text("同步中…", "Syncing…")}
                  </span>
                ) : syncNotice ? (
                  <span className="nodes-chip online" role="status">
                    ✓ {syncNotice}
                  </span>
                ) : null
              )}
            </div>
            <p className="nodes-card-sub">
              {text(
                "控制允许此电脑上的助手在后台任务中调用哪些引擎；日常对话的主引擎请在「助手设置」中单独选择。开关立即生效（至少保留 1 项）。",
                "Control which engines assistants on this computer may invoke for background work; pick each assistant's main chat engine in Assistant settings. Switches apply live (keep at least 1).",
              )}
            </p>
          </div>
          {canManage && (
            <div className="nodes-card-head-actions">
              <button
                type="button"
                className="nodes-btn accent-ghost sm"
                disabled={refreshMutation.isPending || capabilitiesQuery.isPending}
                onClick={() => void refreshMutation.mutateAsync()}
              >
                <RefreshCw size={13} className={refreshMutation.isPending ? "node-spin" : ""} aria-hidden="true" />
                {refreshMutation.isPending ? text("正在刷新…", "Refreshing…") : text("刷新模型", "Refresh models")}
              </button>
              <button
                type="button"
                className="nodes-btn sm"
                data-testid="add-custom-acp-btn"
                disabled={busy || capabilitiesQuery.isPending}
                onClick={() => {
                  setEditingAcpItem(null);
                  setAcpModalError(null);
                  setAcpModalOpen(true);
                }}
              >
                <NodeIcon name="plus" />
                {text("连接其他引擎", "Connect engine")}
              </button>
            </div>
          )}
        </div>

        {!canManage ? (
          <div className="nodes-flat-row">
            <p className="nodes-flat-sub">
              {offline
                ? text(
                    "节点当前离线，恢复在线后可查看或切换 AI 执行引擎与安全把关模型。",
                    "Node is offline. Reconnect to view or toggle AI execution engines and safety review model.",
                  )
                : text(
                    "节点正在升级切换或恢复中，完成后可调整 AI 执行引擎与安全把关模型。",
                    "Node is updating or recovering. Wait until ready to edit these settings.",
                  )}
            </p>
          </div>
        ) : capabilitiesQuery.isPending ? (
          <div className="nodes-flat-row">
            <p className="nodes-flat-sub">{text("正在读取节点执行引擎与模型…", "Loading node execution engines and models…")}</p>
          </div>
        ) : capabilitiesQuery.isError && !capabilitiesQuery.data ? (
          <div className="nodes-flat-row">
            <p className="node-runtime-status err" role="alert">
              {text("暂时无法读取节点能力目录，请稍后重试。", "Unable to load node capabilities right now.")}
            </p>
            <button type="button" className="nodes-btn sm" onClick={() => void capabilitiesQuery.refetch()}>
              {text("重试", "Retry")}
            </button>
          </div>
        ) : (
          <>
            {capabilitiesQuery.isError && (
              <div className="nodes-flat-row">
                <p className="node-runtime-status" role="status">
                  {text(
                    "刷新节点能力目录失败，当前显示上次读取的结果。",
                    "Could not refresh node capabilities. Showing last known state.",
                  )}
                </p>
                <button type="button" className="nodes-btn sm" onClick={() => void capabilitiesQuery.refetch()}>
                  {text("重试", "Retry")}
                </button>
              </div>
            )}
            {(refreshError || engineSaveError) && (
              <div className="nodes-inline-alert err" role="alert" data-testid="engine-save-error" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                <span>{engineSaveError || refreshError}</span>
                {engineResultUncertain && (
                  <button
                    type="button"
                    className="nodes-btn sm"
                    disabled={capabilitiesQuery.isFetching}
                    onClick={() => {
                      void capabilitiesQuery.refetch().then((refreshed) => {
                        if (!refreshed.isError && refreshed.data) {
                          setEngineSaveError(null);
                          setEngineResultUncertain(false);
                        }
                      });
                    }}
                  >
                    {capabilitiesQuery.isFetching ? text("核对中…", "Checking…") : text("重新核对", "Recheck")}
                  </button>
                )}
              </div>
            )}

            <div role="group" aria-label={text("节点开放的 AI 执行引擎", "AI execution engines on this node")}>
              {orderedRuntimes.map((rt) => {
                const entry = catalogByRuntime.get(rt);
                const isCustom = isCustomAcpWorkerRuntime(rt);
                const checked = selectedRuntimes.includes(rt);
                const isLastEnabled = checked && selectedRuntimes.length === 1;
                const available = rt === "dsh" ? true : Boolean(entry?.available);
                const isUnverifiedCustomDraft = isCustom && !available && !checked;
                const status = entry?.model_probe_status ?? (rt === "dsh" ? "ready" : "unprobed");
                const modelCount = rt === "dsh" ? Math.max(entry?.models.length ?? 0, models.length) : (entry?.models.length ?? 0);
                const defaultModel =
                  rt === "dsh"
                    ? (capabilitiesQuery.data?.platform_default_model ?? entry?.default_model ?? null)
                    : (entry?.default_model ?? null);

                const explicitDefaultDisplay =
                  rt === "dsh" && defaultModel
                    ? models.find((m) => m.name === defaultModel)?.display_name ||
                      capabilitiesQuery.data?.guardrail?.model_display_name
                    : null;
                const shownDefault = formatCleanEngineDefaultModel(defaultModel, explicitDefaultDisplay);
                const labelText = consumerRuntimeDisplayName(rt, zh, entry?.display_name);
                const notLoggedIn =
                  entry?.unready_reason === "not_logged_in" || entry?.auth_status === "unauthenticated";
                const statusPill = resolveNodeEngineStatusPill({
                  checked,
                  available,
                  isCustom,
                  modelCount,
                  probeStatus: status,
                  authStatus: entry?.auth_status,
                  unreadyReason: entry?.unready_reason,
                  zh,
                });

                const metaLine = !available
                  ? isCustom && entry?.detail
                    ? entry.detail
                    : checked
                      ? text("已预先开启 · 本机安装对应工具后自动可用", "Pre-enabled · Activates automatically once installed")
                      : text("本机尚未安装 · 安装后自动识别", "Not installed on this computer yet")
                  : notLoggedIn
                    ? text(
                        "本机已安装但尚未登录 · 请先在本机完成登录后再用于主对话或任务执行",
                        "Installed locally but not signed in yet · Sign in on this computer before using",
                      )
                    : status === "ready" || status === "cached"
                      ? text(
                          `已发现 ${modelCount} 个模型${shownDefault ? ` · 默认 ${shownDefault}` : ""}`,
                          `${modelCount} models discovered${shownDefault ? ` · default ${shownDefault}` : ""}`,
                        )
                      : status === "unavailable"
                        ? isCustom && entry?.detail
                          ? entry.detail
                          : text(
                              "暂未探测到模型列表 · 可点右上角「刷新模型」重新检查",
                              "Model list unavailable · Click Refresh models above to recheck",
                            )
                        : text("尚未探测模型列表（可点击右上角刷新模型）", "Models not probed yet (click Refresh models)");

                const customModeBadge =
                  isCustom && available && entry?.acp?.mode?.trim()
                    ? (() => {
                        const modeId = entry.acp.mode.trim();
                        const matched = entry.acp.available_modes?.find((m) => m.id === modeId);
                        const label = matched?.name && matched.name !== matched.id ? `${matched.name} (${matched.id})` : modeId;
                        return text(`模式: ${label}`, `Mode: ${label}`);
                      })()
                    : null;
                const customCommandMeta =
                  isCustom && entry?.acp
                    ? `${entry.acp.command}${entry.acp.args.length ? ` ${entry.acp.args.join(" ")}` : ""}${
                        entry.acp.env_keys && entry.acp.env_keys.length > 0
                          ? text(` · ${entry.acp.env_keys.length} 项密文环境变量`, ` · ${entry.acp.env_keys.length} secret env`)
                          : ""
                      }`
                    : null;
                const confirmingDelete = isCustom && confirmDeleteId === rt;
                const switchTitle = isLastEnabled
                  ? text("至少需要保留 1 个开启的执行引擎", "Keep at least 1 execution engine enabled")
                  : isUnverifiedCustomDraft
                    ? text("请先点击「编辑」完成连接验证后再启用", "Click Edit to verify connection before enabling")
                    : undefined;

                return (
                  <div
                    key={rt}
                    className={`nodes-engine-row${!checked ? " is-off" : ""}${busy ? " disabled" : ""}`}
                    data-testid={`node-runtime-row-${rt}`}
                  >
                    <div className="nodes-engine-brand-main">
                      <RuntimeBrandTile
                        runtime={rt}
                        displayName={entry?.display_name}
                        command={entry?.acp?.command}
                        muted={!checked || !available}
                      />
                      <div className="nodes-engine-body">
                        <div className="nodes-engine-top">
                          <span className="nodes-engine-name">{labelText}</span>
                          <span className={`nodes-chip ${statusPill.tone}`}>{statusPill.label}</span>
                          {customModeBadge && (
                            <span className="node-runtime-mode-pill" data-testid={`acp-mode-pill-${rt}`}>
                              {customModeBadge}
                            </span>
                          )}
                          {isLastEnabled && (
                            <span className="node-runtime-lock-pill" data-testid={`last-enabled-lock-${rt}`}>
                              {text("至少保留 1 项", "Keep at least 1")}
                            </span>
                          )}
                        </div>
                        <span className={`nodes-engine-meta${!available && isCustom && entry?.detail ? " err" : ""}`}>
                          {metaLine}
                        </span>
                        {customCommandMeta && (
                          <span className="nodes-engine-meta node-runtime-cmd-meta">{customCommandMeta}</span>
                        )}
                      </div>
                    </div>

                    <div className="nodes-engine-right">
                      {isCustom && entry && (
                        confirmingDelete ? (
                          <>
                            <button
                              type="button"
                              className="nodes-btn danger sm"
                              disabled={busy}
                              data-testid={`confirm-delete-acp-${rt}`}
                              onClick={() => deleteAcpMutation.mutate(rt)}
                            >
                              {deleteAcpMutation.isPending ? text("删除中…", "Deleting…") : text("确认删除", "Confirm")}
                            </button>
                            <button
                              type="button"
                              className="nodes-btn sm"
                              disabled={busy}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              {text("取消", "Cancel")}
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="nodes-btn ghost sm"
                              disabled={busy}
                              data-testid={`edit-acp-${rt}`}
                              onClick={() => {
                                setEditingAcpItem(entry);
                                setAcpModalError(null);
                                setAcpModalOpen(true);
                              }}
                            >
                              {text("编辑", "Edit")}
                            </button>
                            <button
                              type="button"
                              className="nodes-btn danger-ghost sm"
                              disabled={busy || isLastEnabled}
                              title={isLastEnabled ? switchTitle : undefined}
                              data-testid={`delete-acp-${rt}`}
                              onClick={() => setConfirmDeleteId(rt)}
                            >
                              {text("删除", "Delete")}
                            </button>
                          </>
                        )
                      )}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={checked}
                        aria-label={labelText}
                        title={switchTitle}
                        disabled={busy || isLastEnabled || isUnverifiedCustomDraft}
                        className={`nodes-switch${checked ? " checked" : ""}`}
                        onClick={() => handleToggleRuntime(rt)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      {canManage && capabilitiesQuery.data && (
        <NodeRuntimeGuardrailBlock
          nodeId={nodeId}
          zh={zh}
          models={models}
          platformDefaultModel={capabilitiesQuery.data?.platform_default_model}
          guardrailDisplayName={capabilitiesQuery.data?.guardrail?.model_display_name}
          approvalModel={approvalModel}
          approvalOutOfCatalog={approvalOutOfCatalog}
          disabled={saveMutation.isPending}
          returnTo={effectiveReturnTo}
          syncPending={syncTarget === "guardrail" && saveMutation.isPending}
          syncNotice={syncTarget === "guardrail" ? syncNotice : null}
          errorMessage={guardrailSaveError}
          onRecheck={
            guardrailResultUncertain
              ? () => {
                  void capabilitiesQuery.refetch().then((refreshed) => {
                    if (!refreshed.isError && refreshed.data) {
                      setGuardrailSaveError(null);
                      setGuardrailResultUncertain(false);
                      setFailedGuardrailTarget(null);
                    }
                  });
                }
              : undefined
          }
          recheckPending={capabilitiesQuery.isFetching}
          onRetry={
            failedGuardrailTarget !== null
              ? () => handleChangeApprovalModel(failedGuardrailTarget)
              : undefined
          }
          onChange={handleChangeApprovalModel}
        />
      )}

      <CustomAcpWorkerModal
        open={acpModalOpen}
        editingItem={editingAcpItem}
        existingIds={existingCustomIds}
        submitting={upsertAcpMutation.isPending}
        errorMessage={acpModalError}
        onClearError={() => setAcpModalError(null)}
        onClose={() => {
          setAcpModalOpen(false);
          setEditingAcpItem(null);
          setAcpModalError(null);
        }}
        onProbe={async (payload, signal) => (await probeNodeAcpWorker(nodeId, payload, signal)).probe}
        onSubmit={async (runtimeId, payload) => {
          const res = await upsertAcpMutation.mutateAsync({ runtimeId, payload });
          return res.catalog_item;
        }}
      />
    </div>
  );
}
