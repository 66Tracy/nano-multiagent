import { AgentConfigRequestError, getAgentConfigRequestDetail } from "./im-agent-config-api";

export type AgentConfigErrorRecoveryAction = "view_deletion";

export interface FormattedAgentConfigError {
  summary: string;
  diagnostic?: string;
  recoveryAction?: AgentConfigErrorRecoveryAction;
}

/**
 * Format a structured or raw Agent configuration rejection into plain user-facing copy,
 * keeping raw technical codes/details inside a collapsible diagnostic payload.
 *
 * Args:
 *   input: Error code, raw server detail, locale flag, and optional computer display name.
 *
 * Returns:
 *   Plain-language summary, optional collapsible diagnostic text, and optional recovery action.
 */
export function formatAgentConfigError(input: {
  code?: string | null;
  detail?: string | null;
  zh: boolean;
  nodeName?: string | null;
}): FormattedAgentConfigError {
  const { code, zh, nodeName } = input;
  const rawDetail = (input.detail ?? "").trim();
  const trimmedCode = (code ?? "").trim();
  const inferred = inferCodeFromDetail(rawDetail);
  const normalizedCode = (!trimmedCode || trimmedCode === "invalid_agent_config")
    ? (inferred || trimmedCode || null)
    : trimmedCode;
  const diagnostic = buildDiagnostic(normalizedCode, rawDetail);
  const host = (nodeName ?? "").trim() || (zh ? "运行电脑" : "Computer");

  switch (normalizedCode) {
    case "agent_deletion_cleanup_incomplete":
      return {
        summary: zh
          ? "该助手此前的删除清理中途受阻，当前不可修改配置。请先前往删除状态重试完成清理。"
          : "A previous deletion cleanup did not finish on this computer. Retry cleanup from deletion status.",
        diagnostic,
        recoveryAction: "view_deletion",
      };
    case "agent_deletion_requested":
      return {
        summary: zh
          ? "该助手存在未完成的删除记录，当前无法保存配置。请前往查看删除状态。"
          : "This assistant has an active deletion record and cannot save changes. Check deletion status.",
        diagnostic,
        recoveryAction: "view_deletion",
      };
    case "agent_configuration_pending_unsafe":
      return {
        summary: zh
          ? "当前存在尚未确认的创建或配置变更，暂无法确认安全范围，请稍后刷新状态核实。"
          : "An unconfirmed creation or configuration change prevents verifying a safe scope. Refresh status shortly.",
        diagnostic,
      };
    case "agent_node_offline":
      return {
        summary: zh ? `${host}当前离线，暂无法生效。` : `${host} is offline. Try again when it reconnects.`,
        diagnostic,
      };
    case "catalog_timeout":
    case "catalog_busy":
      return {
        summary: zh ? "电脑响应较慢，本次修改未生效，请稍后重试。" : "The computer did not respond in time. Changes were not saved.",
        diagnostic,
      };
    case "capability_in_use":
      return {
        summary: zh ? "该能力正在被进行中的任务使用，请先暂停或完成后再关闭。" : "This capability is in use by active work. Finish or pause active work first.",
        diagnostic,
      };
    case "invalid_capability_dependencies":
      return {
        summary: zh ? "所选能力之间存在依赖冲突，修改未保存。" : "Selected capabilities have missing dependencies. Changes were not saved.",
        diagnostic,
      };
    case "capability_unavailable":
    case "unsupported_for_main_runtime":
      return {
        summary: zh ? "当前主运行引擎或运行电脑暂不支持该能力。" : "This capability is not supported by the current engine or computer.",
        diagnostic,
      };
    case "capability_usage_unavailable":
      return {
        summary: zh ? "暂时无法确认助手正在使用哪些功能，请稍后再试。" : "Could not check which features are in use. Try again shortly.",
        diagnostic,
      };
    case "cli_runtime_unready":
      return {
        summary: zh ? "所选外部引擎尚未就绪，请在运行电脑上检查安装和登录状态。" : "The selected external engine is not ready. Check its installation and sign-in on the computer.",
        diagnostic,
      };
    case "agent_busy":
      return {
        summary: zh ? "助手还有工作在进行，请等它完成后重试。" : "The assistant is still working. Wait for it to finish and retry.",
        diagnostic,
      };
    case "agent_disabled":
      return {
        summary: zh ? "助手未启用，请先启用助手后再修改。" : "Enable the assistant before applying this change.",
        diagnostic,
      };
    case "workspace_parent_missing":
    case "workspace_parent_unusable":
    case "workspace_target_not_directory":
    case "workspace_initialization_failed":
    case "workspace_already_assigned":
      return {
        summary: zh ? "工作区路径不可用，请检查运行电脑上的目录权限与路径设置。" : "The workspace path is unusable. Check the directory and permissions on the computer.",
        diagnostic,
      };
    case "profile_version_conflict":
    case "operation_conflict":
      return {
        summary: zh ? "设置在别处已更新，请核对最新设置后重试。" : "Settings were updated elsewhere. Review the latest configuration and retry.",
        diagnostic,
      };
    default:
      return {
        summary: zh ? "本次修改未生效，可展开诊断信息查看原因后重试。" : "Changes did not take effect. Expand diagnostic details to inspect the cause.",
        diagnostic,
      };
  }
}

/** Extract code/detail from an unknown thrown error and format it for inline or toast display. */
export function formatAgentConfigRequestError(
  error: unknown,
  zh: boolean,
  nodeName?: string | null,
): FormattedAgentConfigError {
  const code = error instanceof AgentConfigRequestError ? error.code : null;
  const detail = getAgentConfigRequestDetail(error);
  return formatAgentConfigError({ code, detail, zh, nodeName });
}

function inferCodeFromDetail(detail: string): string | null {
  if (!detail) return null;
  if (/deletion cleanup did not finish/i.test(detail)) return "agent_deletion_cleanup_incomplete";
  if (/agent deletion requested/i.test(detail)) return "agent_deletion_requested";
  return null;
}

function buildDiagnostic(code: string | null, detail: string): string | undefined {
  const parts: string[] = [];
  if (code) parts.push(`code: ${code}`);
  if (detail && detail !== code) parts.push(detail);
  return parts.length ? parts.join("\n") : undefined;
}
