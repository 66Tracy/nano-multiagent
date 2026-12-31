import { isLegacyPermissionFallbackContent, normalizePermissionDecision } from "@nano/product-contracts/permission-presentation";
import type { Message } from "../chat-types";
import type { ReadingItem } from "../reading-timeline";
import { shouldGroupWithPreviousMessage } from "./message-grouping";

/** A standalone approval replaces only the generated preview, never accompanying prose or a process panel. */
export function isStandaloneApproval(message: Message): boolean {
  const requests = message.permission_requests;
  if (message.sender.type !== "agent" || !requests?.length) return false;
  const summary = message.process_summary;
  return !message.tool_calls?.length && !message.thinking?.length && !message.background_returns?.length &&
    !message.reply_process?.length && !summary?.tool_count && !summary?.thinking_count && !summary?.background_return_count &&
    !Object.values(summary?.reply_process_counts ?? {}).some(count => count > 0) &&
    !message.attachments?.length && !message.interactive && !message.task_cards?.length &&
    isLegacyPermissionFallbackContent(message.content, requests);
}

function allowedWorker(message: Message) {
  const request = message.permission_requests![0]!;
  if (request.status !== "resolved" || normalizePermissionDecision(request.decision) !== "allow_once" ||
      !request.agent_id || !request.worker?.workerId.trim() || request.worker.isMainAgent) return;
  return request;
}

function sameDispatch(previous: Message, current: Message) {
  const left = allowedWorker(previous);
  const right = allowedWorker(current);
  return left && right && left.agent_id === right.agent_id && previous.conversation_id === current.conversation_id &&
    left.worker!.workerId === right.worker!.workerId && left.worker!.runtime === right.worker!.runtime &&
    left.worker!.label === right.worker!.label && shouldGroupWithPreviousMessage(
      {kind: "live", message: previous}, {kind: "live", message: current}, false,
    );
}

/** Index the original messages by ID. A singleton gets the compact card without losing its own actions. */
export function approvalRuns(rows: ReadingItem[], times: ReadonlyMap<string, string>,
  topics: ReadonlyMap<string, unknown>, firstUnread?: string | null) {
  const runs = new Map<string, Message[]>();
  let current: Message[] = [];
  for (const row of rows) {
    const m = row.type === "message" ? row.message : null;
    if (!m || m.delivery_status !== "completed" || m.permission_requests?.length !== 1 || !isStandaloneApproval(m) ||
        m.thread || topics.has(m.id) || m.reply_to || m.sticker || m.system_notice || m.interaction_reply ||
        m.credential_requests?.length || m.event_source_proposals?.length || m.token_usage) {
      current = [];
      continue;
    }
    const previous = current.at(-1);
    if (!previous || times.has(m.id) || firstUnread === m.id || !sameDispatch(previous, m)) current = [];
    current.push(m);
    runs.set(m.id, current);
  }
  return runs;
}
