import { useMemo, useSyncExternalStore } from "react";
import type { Conversation } from "./chat-types";

export interface ActiveOpenThreadUnreadProjection {
  conversationId: string;
  unreadCount: number;
  mainUnreadCount: number;
  unreadThreadCount: number;
}

let currentProjection: ActiveOpenThreadUnreadProjection | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return currentProjection;
}

/** Publish the active conversation's open-thread unread projection so outer chrome stays in sync. */
export function setActiveOpenThreadUnreadProjection(next: ActiveOpenThreadUnreadProjection | null): void {
  if (
    currentProjection === next
    || (currentProjection !== null
      && next !== null
      && currentProjection.conversationId === next.conversationId
      && currentProjection.unreadCount === next.unreadCount
      && currentProjection.mainUnreadCount === next.mainUnreadCount
      && currentProjection.unreadThreadCount === next.unreadThreadCount)
  ) {
    return;
  }
  currentProjection = next;
  emit();
}

/** Apply the active open-thread unread projection to a conversation list (e.g. AppShell nav badge). */
export function useProjectedConversationsForOpenThread(conversations: Conversation[]): Conversation[] {
  const projection = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => {
    if (!projection) return conversations;
    let changed = false;
    const mapped = conversations.map((conversation) => {
      if (conversation.id !== projection.conversationId) return conversation;
      if (
        conversation.unread_count === projection.unreadCount
        && conversation.main_unread_count === projection.mainUnreadCount
        && conversation.unread_thread_count === projection.unreadThreadCount
      ) {
        return conversation;
      }
      changed = true;
      return {
        ...conversation,
        unread_count: projection.unreadCount,
        main_unread_count: projection.mainUnreadCount,
        unread_thread_count: projection.unreadThreadCount,
      };
    });
    return changed ? mapped : conversations;
  }, [conversations, projection]);
}
