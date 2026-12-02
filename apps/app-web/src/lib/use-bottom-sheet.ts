"use client";

import { useCallback, useEffect, useRef, type TouchEvent } from "react";

export const SWIPE_DISMISS_THRESHOLD_PX = 60;

/** Bind the returned handlers only to the grab handle, not the scrollable body.
 * Callers own responsive visibility, mounting and transitions. In particular,
 * scroll lock follows `open`, not the viewport or the identity of `onClose`. */
export function useBottomSheet(open: boolean, onClose: () => void, kind: "chat" | "comment") {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (kind === "chat") event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, kind]);

  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  const startY = useRef<number | null>(null);
  const deltaY = useRef(0);
  // Chat ignores empty touch lists; comments clear an empty start and use
  // zero as the coordinate of an empty move during an active gesture.
  const onTouchStart = useCallback((event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    if (!touch && kind === "chat") return;
    startY.current = touch?.clientY ?? null;
    deltaY.current = 0;
  }, [kind]);
  const onTouchMove = useCallback((event: TouchEvent<HTMLDivElement>) => {
    if (startY.current === null) return;
    const touch = event.touches[0];
    if (!touch && kind === "chat") return;
    deltaY.current = Math.max(0, (touch?.clientY ?? 0) - startY.current);
  }, [kind]);
  const onTouchEnd = useCallback(() => {
    if (deltaY.current >= SWIPE_DISMISS_THRESHOLD_PX) onClose();
    startY.current = null;
    deltaY.current = 0;
  }, [onClose]);

  return { onTouchStart, onTouchMove, onTouchEnd };
}
