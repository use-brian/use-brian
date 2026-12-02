"use client";

import { useCallback, useEffect, type KeyboardEvent, type RefObject } from "react";
import {
  acceptsMentionSelection,
  mentionNavigationDelta,
  nextMentionSelectionIndex,
} from "./multi-assistant-response";

/** The host owns the query and decides whether an empty menu is open. */
export function useAutocompleteInteractions({
  open, containerRef, listRef, selectedIndex, setSelectedIndex,
  candidateCount, selectedValue, insert, dismiss,
}: {
  open: boolean;
  containerRef: RefObject<HTMLElement | null>;
  listRef: RefObject<HTMLElement | null>;
  selectedIndex: number;
  setSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  candidateCount: number;
  selectedValue: string | undefined;
  insert: (value: string) => void;
  dismiss: () => void;
}) {
  // A pointer anywhere outside the field + popup collapses it. Capture phase
  // so it beats whatever the click is actually for.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const root = containerRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) {
        return;
      }
      dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, dismiss, containerRef]);

  // Keep the active option visible while keyboard navigation cycles a roster
  // longer than the popup's scrollable viewport.
  useEffect(() => {
    if (!open) return;
    const active = listRef.current?.querySelector('[aria-selected="true"]');
    active?.scrollIntoView?.({ block: "nearest" });
  }, [open, selectedIndex, listRef]);

  return useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (!open || event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
        return;
      }
      if (acceptsMentionSelection(event.key, event.shiftKey)) {
        if (selectedValue === undefined) return;
        // preventDefault keeps Enter from sending the half-typed draft and
        // Tab from leaving the field.
        event.preventDefault();
        insert(selectedValue);
        return;
      }
      const navigationDelta = mentionNavigationDelta(event.key);
      if (navigationDelta !== null && candidateCount > 0) {
        event.preventDefault();
        setSelectedIndex((current) =>
          nextMentionSelectionIndex(current, candidateCount, navigationDelta),
        );
      }
    },
    [candidateCount, dismiss, insert, open, selectedValue, setSelectedIndex],
  );
}
