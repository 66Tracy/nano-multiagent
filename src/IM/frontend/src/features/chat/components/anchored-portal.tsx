import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  bindAnchoredPosition,
  type AnchoredPopoverPlacement,
} from "./bind-anchored-popover";

export interface AnchoredPortalProps extends HTMLAttributes<HTMLDivElement> {
  /** Trigger element ref used as the positioning anchor. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Optional ref to inspect or contain-check the portaled floating surface. */
  panelRef?: RefObject<HTMLDivElement | null>;
  /** Preferred placement relative to `anchorRef`. */
  placement: AnchoredPopoverPlacement;
  /** Gap in CSS px between the anchor edge and the floating surface. */
  gap?: number;
  /** Minimum margin in CSS px from viewport edges. */
  viewportPadding?: number;
  /** Invoked if a previously visible anchor collapses to 0x0 or detaches. */
  onAnchorHidden?: () => void;
  children: ReactNode;
}

/**
 * Render a floating popover, menu, or tooltip into `document.body` so ancestor
 * `overflow: hidden` / `overflow: auto` split panes cannot clip it, while
 * keeping it anchored to `anchorRef` and clamped inside the viewport.
 */
export function AnchoredPortal({
  anchorRef,
  panelRef,
  placement,
  gap,
  viewportPadding,
  onAnchorHidden,
  children,
  ...rest
}: AnchoredPortalProps) {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const resolvedRef = panelRef ?? internalRef;

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    return bindAnchoredPosition(resolvedRef, anchor, {
      placement,
      gap,
      viewportPadding,
      onAnchorHidden,
    });
  }, [anchorRef, resolvedRef, placement, gap, viewportPadding, onAnchorHidden]);

  const content = (
    <div {...rest} ref={resolvedRef}>
      {children}
    </div>
  );

  if (typeof document === "undefined") {
    return content;
  }
  return createPortal(content, document.body);
}
