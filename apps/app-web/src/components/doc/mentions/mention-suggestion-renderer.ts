"use client";

import { ReactRenderer } from "@tiptap/react";
import type { SuggestionOptions, SuggestionProps } from "@tiptap/suggestion";
import { onViewportChange, positionSuggestionPopup } from "@/lib/popup-clamp";
import { createSuggestionDismiss } from "../suggestion-dismiss";
import {
  MentionPopup,
  type MentionItem,
  type MentionPopupProps,
  type MentionPopupRef,
  type MentionTab,
} from "./mention-popup";

/** The plugin supplies rows and selection policy; this owns the popup lifetime. */
export function createMentionSuggestionRenderer<T extends MentionItem>(
  initialTab: MentionTab,
  popupProps: (props: SuggestionProps<T, T>) => Omit<MentionPopupProps, "initialTab">,
): NonNullable<SuggestionOptions<T, T>["render"]> {
  return () => {
    let component: ReactRenderer<MentionPopupRef, MentionPopupProps> | null = null;
    // Escape-to-close — see `suggestion-dismiss.ts`. The plugin stays
    // active while `@…` is in the doc, so returning `true` alone never
    // closed the popup; we hide it and skip updates for this token.
    const dismiss = createSuggestionDismiss();

    // Clamp + flip inside the visible viewport (responsive contract
    // M5); re-placed when the keyboard changes the visual viewport.
    let lastProps: SuggestionProps<T, T> | null = null;
    let stopViewport: (() => void) | null = null;
    const position = (props: SuggestionProps<T, T>) => {
      lastProps = props;
      const el = component?.element as HTMLElement | undefined;
      if (!el) return;
      const rect = props.clientRect?.();
      if (!rect) return;
      positionSuggestionPopup(el, rect, { width: 320, height: 300 });
    };

    return {
      onStart: (props) => {
        dismiss.reset();
        stopViewport = onViewportChange(() => {
          if (lastProps) position(lastProps);
        });
        component = new ReactRenderer<MentionPopupRef, MentionPopupProps>(MentionPopup, {
          props: { ...popupProps(props), initialTab },
          editor: props.editor,
        });
        if (typeof document !== "undefined") {
          document.body.appendChild(component.element);
        }
        position(props);
      },
      onUpdate: (props) => {
        if (dismiss.shouldSkipUpdate()) return;
        component?.updateProps(popupProps(props));
        position(props);
      },
      onKeyDown: (props) => {
        const action = dismiss.onKey(props.event.key);
        if (action === "dismiss") {
          if (component) (component.element as HTMLElement).style.display = "none";
          return true;
        }
        if (action === "passthrough") return false;
        return component?.ref?.onKeyDown(props) ?? false;
      },
      onExit: () => {
        dismiss.reset();
        stopViewport?.();
        stopViewport = null;
        lastProps = null;
        if (component) {
          component.element.parentNode?.removeChild(component.element);
          component.destroy();
          component = null;
        }
      },
    };
  };
}
