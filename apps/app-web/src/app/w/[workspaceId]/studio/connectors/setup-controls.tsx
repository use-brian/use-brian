import type { ComponentProps, Dispatch, ReactNode, SetStateAction } from "react";
import { useT } from "@/lib/i18n/client";
import { isPhoneViewport } from "@/lib/viewport";

type SetupInputProps = Pick<ComponentProps<"input">, "type" | "autoComplete" | "inputMode" | "onBlur" | "spellCheck"> & {
  placeholder: string;
  value: string;
  onValueChange: (value: string) => void;
  onEnter?: () => void;
  initialFocus?: boolean;
  mono?: boolean;
};

export function SetupInput({ onValueChange, onEnter, initialFocus, mono, type = "text", ...input }: SetupInputProps) {
  return (
    <input
      {...input}
      type={type}
      onChange={(event) => onValueChange(event.target.value)}
      onKeyDown={onEnter && ((event) => { if (event.key === "Enter") onEnter(); })}
      autoFocus={initialFocus && !isPhoneViewport()}
      className={`w-full text-[16px] md:text-sm ${mono ? "font-mono " : ""}bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30`}
    />
  );
}

export function SetupDisclosure({ label, open, setOpen, children }: {
  label: string;
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  children: ReactNode;
}) {
  return (
    <>
      <button
        onClick={() => setOpen((visible) => !visible)}
        className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground transition-colors"
      >
        {label}
      </button>
      {open && children}
    </>
  );
}

export function SetupActions(props: {
  error?: string | null;
  onCancel: () => void;
  onSubmit: () => void;
  disabled: boolean;
  busy: boolean;
  busyLabel: string;
  submitLabel: string;
}) {
  const tc = useT().settings.connectors;
  return (
    <>
      {props.error && <p className="text-xs text-destructive">{props.error}</p>}
      <div className="flex gap-2">
        <button
          onClick={props.onCancel}
          className="text-xs font-medium border border-border px-3 py-1 rounded-lg text-muted-foreground hover:bg-muted transition-colors min-h-11 sm:min-h-0"
        >
          {tc.cancel}
        </button>
        <button
          onClick={props.onSubmit}
          disabled={props.disabled || props.busy}
          className="text-xs font-medium bg-action text-action-foreground px-3 py-1 rounded-lg hover:bg-action/90 disabled:opacity-50 transition-colors min-h-11 sm:min-h-0"
        >
          {props.busy ? props.busyLabel : props.submitLabel}
        </button>
      </div>
    </>
  );
}
