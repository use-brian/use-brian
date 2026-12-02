import { useMemo, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { StudioAssistantSummary } from "@/lib/api/studio";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// 16px below `md` (M4): iOS zooms the dialog on a 14px focus and stays
// zoomed; the constant carries the floor so every field it dresses does.
const FIELD_INPUT =
  "text-[16px] md:text-sm rounded-md border border-border bg-background px-2 py-1.5 disabled:opacity-50";

export function useSetupField() {
  const [value, setValue] = useState("");
  return { value, setValue };
}

type SetupFieldProps = {
  label: string;
  icon?: ReactNode;
  binding: ReturnType<typeof useSetupField>;
  placeholder: string;
  disabled: boolean;
  secret?: boolean;
  prose?: boolean;
  tall?: boolean;
  maxLength?: number;
  hint?: string;
};

export function SetupField({
  label, icon, binding: { value, setValue }, placeholder, disabled,
  secret, prose, tall, maxLength, hint,
}: SetupFieldProps) {
  return (
    <label className="flex flex-col gap-1">
      <span className={cn("text-xs font-medium", icon && "inline-flex items-center gap-1.5")}>
        {icon}{label}
      </span>
      <input
        type={secret ? "password" : "text"}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        maxLength={maxLength}
        className={cn(FIELD_INPUT, !prose && "font-mono", tall && "max-md:min-h-11")}
      />
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

export function SetupAssistantSelect({ assistants, value, onChange, noneLabel, placeholder, disabled, triggerClassName }: {
  assistants: StudioAssistantSummary[];
  value: string;
  onChange: (value: string) => void;
  noneLabel?: string;
  placeholder?: string;
  disabled: boolean;
  triggerClassName?: string;
}) {
  // Base UI's <SelectValue> renders the raw value (the "__none__" sentinel or an
  // assistant UUID) unless the Root gets an items map; this id→name map (plus
  // the None label) makes the trigger show readable text.
  const items = useMemo(() => ({
    ...(noneLabel !== undefined ? { __none__: noneLabel } : {}),
    ...Object.fromEntries(assistants.map((a) => [a.id, a.name])),
  }), [assistants, noneLabel]);

  return (
    <Select
      value={value || (noneLabel !== undefined ? "__none__" : "")}
      onValueChange={(v) => onChange(v && v !== "__none__" ? v : "")}
      items={items}
      disabled={disabled}
    >
      <SelectTrigger size="sm" className={triggerClassName}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {noneLabel !== undefined && <SelectItem value="__none__">{noneLabel}</SelectItem>}
        {assistants.map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

/** Keep feedback local to the owning form, even when provider tabs switch. */
export function useSetupClipboard() {
  const [copied, setCopied] = useState(false);
  function copy(value: string) {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }
  return { copied, copy };
}
