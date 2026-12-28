import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { i18n } from "../../../i18n";
import { EmojiPicker } from "../emoji/emoji-picker";
import { bindAnchoredPopover, bindAnchoredPosition } from "./bind-anchored-popover";
import { DirectConversationMenu } from "./direct-conversation-menu";
import { NewConversationMenu } from "./new-conversation-menu";
import { TaskDetailDrawer } from "../../tasks/task-detail-drawer";
import { TaskEditor } from "../../tasks/task-editor";
import type { TaskGraph, TaskNode } from "../../tasks/task-graphs-api";

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON() {
      return {};
    },
  };
}

function setElementSize(el: HTMLElement, width: number, height: number) {
  Object.defineProperty(el, "offsetWidth", { configurable: true, value: width });
  Object.defineProperty(el, "offsetHeight", { configurable: true, value: height });
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(makeRect(0, 0, width, height));
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

describe("bugfix-1220: anchored popover positioning & portal convergence", () => {
  const originalInnerWidth = window.innerWidth;
  const originalInnerHeight = window.innerHeight;

  beforeEach(async () => {
    window.localStorage.clear();
    await i18n.changeLanguage("en");
    setViewport(1280, 800);
  });

  afterEach(() => {
    setViewport(originalInnerWidth, originalInnerHeight);
    vi.restoreAllMocks();
  });

  it("clamps above-start popovers inside the viewport and flips when top space is insufficient", () => {
    const anchor = document.createElement("button");
    const panel = document.createElement("div");
    document.body.append(anchor, panel);
    setElementSize(panel, 404, 380);

    // Narrow main column (340px) with right-side panel open: picker opens above trigger at full 404px width
    const cleanupNarrow = bindAnchoredPosition({ current: panel }, anchor, {
      placement: "above-start",
      gap: 10,
      viewportPadding: 12,
      measure: () => makeRect(320, 720, 32, 32),
    });
    expect(panel.style.left).toBe("320px");
    expect(panel.style.top).toBe("330px");
    cleanupNarrow();

    // Right-most thread column near viewport edge: clamped horizontally inside [12, 1280 - 404 - 12]
    const cleanupRightEdge = bindAnchoredPosition({ current: panel }, anchor, {
      placement: "above-start",
      gap: 10,
      viewportPadding: 12,
      measure: () => makeRect(980, 720, 32, 32),
    });
    expect(panel.style.left).toBe("864px");
    expect(panel.style.top).toBe("330px");
    cleanupRightEdge();

    // Near top edge: flips below trigger instead of clipping at top
    const cleanupFlipBelow = bindAnchoredPosition({ current: panel }, anchor, {
      placement: "above-start",
      gap: 10,
      viewportPadding: 12,
      measure: () => makeRect(200, 40, 32, 32),
    });
    expect(panel.style.left).toBe("200px");
    expect(panel.style.top).toBe("82px");
    cleanupFlipBelow();

    anchor.remove();
    panel.remove();
  });

  it("clamps below-end menus on narrow left edges, flips above bottom edges, and tracks visible-to-hidden anchor collapse", () => {
    const anchor = document.createElement("button");
    const panel = document.createElement("div");
    document.body.append(anchor, panel);
    setElementSize(panel, 220, 180);

    // Narrow 216px sidebar: right-aligned menu would be negative without viewport clamping
    const cleanupLeftClamp = bindAnchoredPosition({ current: panel }, anchor, {
      placement: "below",
      gap: 6,
      viewportPadding: 8,
      measure: () => makeRect(160, 48, 32, 32),
    });
    expect(panel.style.left).toBe("8px");
    expect(panel.style.top).toBe("86px");
    cleanupLeftClamp();

    // Near bottom edge: flips above anchor
    const cleanupFlipAbove = bindAnchoredPosition({ current: panel }, anchor, {
      placement: "below",
      gap: 6,
      viewportPadding: 8,
      measure: () => makeRect(400, 740, 32, 32),
    });
    expect(panel.style.top).toBe("554px");
    cleanupFlipAbove();

    // Zero-rect jsdom initial mount does NOT falsely invoke onAnchorHidden
    const onHiddenZero = vi.fn();
    const cleanupZero = bindAnchoredPosition({ current: panel }, anchor, {
      placement: "below",
      measure: () => makeRect(0, 0, 0, 0),
      onAnchorHidden: onHiddenZero,
    });
    expect(onHiddenZero).not.toHaveBeenCalled();
    cleanupZero();

    // Transition from visible -> hidden DOES invoke onAnchorHidden
    let currentRect = makeRect(200, 300, 32, 32);
    const onHiddenCollapse = vi.fn();
    const cleanupCollapse = bindAnchoredPosition({ current: panel }, anchor, {
      placement: "below",
      measure: () => currentRect,
      onAnchorHidden: onHiddenCollapse,
    });
    expect(onHiddenCollapse).not.toHaveBeenCalled();
    currentRect = makeRect(0, 0, 0, 0);
    window.dispatchEvent(new Event("resize"));
    expect(onHiddenCollapse).toHaveBeenCalledTimes(1);
    cleanupCollapse();

    anchor.remove();
    panel.remove();
  });

  it("guards Escape in bindAnchoredPopover during IME composition", () => {
    const anchor = document.createElement("button");
    const panel = document.createElement("div");
    document.body.append(anchor, panel);
    const dismiss = vi.fn();
    const cleanup = bindAnchoredPopover({ current: panel }, anchor, dismiss);

    const composing = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true });
    document.dispatchEvent(composing);
    expect(dismiss).not.toHaveBeenCalled();

    const plain = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    document.dispatchEvent(plain);
    expect(dismiss).toHaveBeenCalledTimes(1);

    cleanup();
    anchor.remove();
    panel.remove();
  });

  it("portals desktop EmojiPicker to document.body outside overflow-hidden chat-pane while keeping mobile inline", () => {
    function Harness({ isMobile }: { isMobile: boolean }) {
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div className="chat-pane" data-testid="clipped-pane" style={{ overflow: "hidden", width: 340 }}>
          <button ref={triggerRef} type="button">
            Emoji
          </button>
          <EmojiPicker
            open
            isMobile={isMobile}
            userId="u-1"
            triggerRef={triggerRef}
            onSelectInlineEmoji={vi.fn()}
            onSelectSticker={vi.fn()}
            onClose={vi.fn()}
          />
        </div>
      );
    }

    const { rerender } = render(<Harness isMobile={false} />);
    const desktopPicker = screen.getByTestId("emoji-picker");
    expect(desktopPicker.parentElement).toBe(document.body);
    expect(screen.getByTestId("clipped-pane").contains(desktopPicker)).toBe(false);

    rerender(<Harness isMobile />);
    const mobilePicker = screen.getByTestId("emoji-picker");
    expect(mobilePicker.classList.contains("chat-emoji-picker--mobile")).toBe(true);
    expect(screen.getByTestId("clipped-pane").contains(mobilePicker)).toBe(true);
  });

  it("portals NewConversationMenu and DirectConversationMenu into document.body outside clipped ancestors", () => {
    const onNewGroup = vi.fn();
    const onOpenConfig = vi.fn();
    render(
      <div data-testid="clipped-host" style={{ overflow: "hidden", width: 216 }}>
        <NewConversationMenu onNewChat={vi.fn()} onNewGroup={onNewGroup} />
        <DirectConversationMenu title="Direct" onOpenConfig={onOpenConfig} />
      </div>,
    );

    const host = screen.getByTestId("clipped-host");
    fireEvent.click(screen.getByTestId("new-conversation-trigger"));
    const createMenu = screen.getByRole("menu", { name: "New conversation" });
    expect(createMenu.parentElement).toBe(document.body);
    expect(host.contains(createMenu)).toBe(false);
    expect(createMenu.classList.contains("chat-conversation-menu-items--create")).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: "Create group" }));
    expect(onNewGroup).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Conversation menu" }));
    const directMenu = screen.getByRole("menu", { name: "Conversation menu" });
    expect(directMenu.parentElement).toBe(document.body);
    expect(host.contains(directMenu)).toBe(false);
    fireEvent.click(screen.getByRole("menuitem", { name: "Agent configuration" }));
    expect(onOpenConfig).toHaveBeenCalledOnce();
  });

  it("portals TaskDetailDrawer more menu without closing the Radix drawer and portals TaskEditor tooltip", () => {
    const node: TaskNode = {
      id: "node-1",
      graph_id: "graph-1",
      title: "Root task",
      description: "",
      status: "todo",
      mode: "none",
      container_id: null,
      depends_on: [],
      links: [],
      can_edit: true,
      can_delete: true,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    } as unknown as TaskNode;
    const graph: TaskGraph = {
      graph_id: "graph-1",
      root_node_id: "node-1",
      version: 1,
      conversation: { id: "conv-1", title: "General", type: "group" },
      nodes: [node],
      edges: [],
    } as unknown as TaskGraph;

    const onClose = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TaskDetailDrawer
            graph={graph}
            node={node}
            docked={false}
            busy={false}
            error=""
            onClose={onClose}
            onSelect={vi.fn()}
            onEnter={vi.fn()}
            onDiscuss={vi.fn()}
            onCopy={vi.fn()}
            onEdit={vi.fn()}
            onAct={async () => {}}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const moreMenu = screen.getByRole("menu");
    expect(moreMenu.parentElement).toBe(document.body);
    expect(moreMenu.classList.contains("tasks-more-dropdown")).toBe(true);

    // Clicking inside the portaled menu should reveal delete confirmation without closing the Radix drawer
    fireEvent.pointerDown(screen.getByRole("menuitem", { name: /Delete/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete/i }));
    expect(onClose).not.toHaveBeenCalled();

    function EditorHarness() {
      const [open] = useState(true);
      return open ? (
        <QueryClientProvider client={client}>
          <TaskEditor target={{ graph, node }} onClose={vi.fn()} onSaved={vi.fn()} />
        </QueryClientProvider>
      ) : null;
    }
    render(<EditorHarness />);
    const helpBtn = screen.getByRole("button", { name: /assignee/i });
    act(() => {
      fireEvent.click(helpBtn);
    });
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip.classList.contains("tasks-field-help-tip")).toBe(true);
  });
});
