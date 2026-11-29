"use client";

import { useState } from "react";
import type { PdfOverlay } from "@use-brian/office-model";
import { useT } from "@/lib/i18n/client";
import { buttonVariants } from "@/components/ui/button";
import { officeInputClassName, officeTextareaClassName } from "../office-chrome";

type ContentOverlay = Extract<PdfOverlay, { kind: "text" | "date" }>;

/** Explicit local drafts: typing must not send one PDF mutation per keystroke. */
export function PdfOverlayContentEditor({ overlay, disabled, onApply }: {
  overlay: ContentOverlay;
  disabled: boolean;
  onApply(value: string): void;
}) {
  const copy = useT().office;
  const current = overlay.kind === "text" ? overlay.text : overlay.date;
  const [draft, setDraft] = useState(current);
  const parsed = overlay.kind === "date" ? new Date(draft) : null;
  const valid = overlay.kind === "text" ? draft.length <= 100_000 :
    /^\d{4}-\d{2}-\d{2}$/.test(draft) && Number.isFinite(parsed!.getTime()) && parsed!.toISOString().slice(0, 10) === draft;
  const label = overlay.kind === "text" ? copy.pdf.overlayTextLabel : copy.pdf.overlayDateLabel;
  return <form className="mt-3 grid gap-2 rounded-lg border bg-background p-3" onSubmit={event => {
    event.preventDefault();
    if (!disabled && valid && draft !== current) onApply(draft);
  }}>
    <label className="grid gap-1 text-xs font-medium"><span>{label}</span>
      {overlay.kind === "text"
        ? <textarea aria-label={label} maxLength={100_000} disabled={disabled} value={draft} onChange={event => setDraft(event.target.value)} className={`${officeTextareaClassName} min-h-20`} />
        : <input aria-label={label} type="date" required disabled={disabled} value={draft} onChange={event => setDraft(event.target.value)} className={officeInputClassName} />}
    </label>
    <button type="submit" disabled={disabled || !valid || draft === current} className={buttonVariants({ variant: "outline", size: "sm" })}>{copy.apply}</button>
  </form>;
}
