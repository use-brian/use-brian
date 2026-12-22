import { useId, useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { format, useT } from "@/lib/i18n/client";
import { cn } from "@/lib/utils";

export function ChannelSettingHelp({ label, children }: { label: string; children: ReactNode }) {
  const title = format(useT().studioPage.channels.config.helpLabel, { label });
  return (
    <Popover>
      <PopoverTrigger
        render={(
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={title}
            className="shrink-0 text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Info aria-hidden="true" />
          </Button>
        )}
      />
      <PopoverContent aria-label={title} align="start" className="w-72 leading-relaxed">
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function ChannelSettingRow({
  label,
  hint,
  help,
  labelId,
  compact = false,
  children,
}: {
  label: string;
  hint?: ReactNode;
  help?: ReactNode;
  labelId?: string;
  compact?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className={cn(
      "flex min-w-0 items-center justify-between",
      compact ? "gap-x-2 py-1" : "flex-wrap gap-x-4 gap-y-2 py-3 first:pt-0",
    )}>
      <div className={cn("min-w-0 flex-1 space-y-1", compact ? "basis-0" : "basis-48")}>
        <div className="flex min-w-0 items-center gap-1">
          <div id={labelId} className="min-w-0 wrap-anywhere text-sm font-medium">{label}</div>
          {help && <ChannelSettingHelp label={label}>{help}</ChannelSettingHelp>}
        </div>
        {hint && <p className="text-sm text-muted-foreground">{hint}</p>}
      </div>
      {compact && children ? <div className="min-w-0 max-w-[48%] shrink-0">{children}</div> : children}
    </div>
  );
}

export function ConfigToggle({
  label,
  hint,
  help,
  compact = false,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  help?: ReactNode;
  compact?: boolean;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className={cn("flex min-w-0 items-center justify-between gap-3", compact ? "py-1" : "py-3 first:pt-0")}>
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 items-center gap-1">
          <label id={`${id}-label`} htmlFor={id} className="min-w-0 wrap-anywhere text-sm font-medium">{label}</label>
          {help && <ChannelSettingHelp label={label}>{help}</ChannelSettingHelp>}
        </div>
        {hint && <p id={`${id}-hint`} className="text-sm text-muted-foreground">{hint}</p>}
      </div>
      <Switch
        id={id}
        aria-labelledby={`${id}-label`}
        aria-describedby={hint ? `${id}-hint` : undefined}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="data-[checked]:bg-foreground"
      />
    </div>
  );
}

const SLACK_REACTIONS = [
  { value: "eyes", glyph: "👀" },
  { value: "brain", glyph: "🧠" },
  { value: "thumbsup", glyph: "👍" },
];

export function reactionGlyph(value: string, format: "slack" | "emoji"): string {
  if (format !== "slack") return value;
  return SLACK_REACTIONS.find((preset) => preset.value === value)?.glyph ?? `:${value}:`;
}

export function ChannelReactionSetting({
  value,
  disabled,
  format = "emoji",
  presets = ["👀", "🧠", "👍"],
  hint,
  onSave,
}: {
  value: string;
  disabled?: boolean;
  format?: "slack" | "emoji";
  presets?: readonly string[];
  hint?: string;
  onSave: (value: string) => void | Promise<boolean | void>;
}) {
  const cfg = useT().studioPage.channels.config;
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const options = format === "slack" ? SLACK_REACTIONS.map((preset) => preset.value) : presets;
  const custom = value !== "" && !options.includes(value);
  const normalizeDraft = (input: string) => format === "slack"
    ? input.trim().replace(/^:|:$/g, "")
    : input.trim();
  const normalized = draft === null ? "" : normalizeDraft(draft);
  const select = (next: string) => {
    setDraft(null);
    if (next !== value) onSave(next);
  };

  return (
    <div className="grid items-center gap-x-4 gap-y-2 py-3 first:pt-0 md:grid-cols-[minmax(0,1fr)_auto]">
      <div className="space-y-1">
        <div id={id} className="text-sm font-medium">{cfg.ackLabel}</div>
        <p className="text-sm text-muted-foreground">{hint ?? cfg.ackHintTelegram}</p>
      </div>
      <div role="group" aria-labelledby={id} className="flex flex-wrap items-center gap-1 md:justify-end">
        {options.map((option) => (
          <Button
            key={option}
            type="button"
            variant="ghost"
            size="icon"
            className="focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-foreground aria-pressed:bg-muted"
            aria-label={format === "slack" ? `:${option}:` : option}
            aria-pressed={value === option}
            disabled={disabled}
            onClick={() => select(option)}
          >
            <span className="text-base">{reactionGlyph(option, format)}</span>
          </Button>
        ))}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            "max-w-36 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-foreground aria-pressed:bg-muted",
            draft !== null && "bg-muted",
          )}
          aria-expanded={draft !== null}
          aria-controls={draft !== null ? `${id}-custom` : undefined}
          aria-pressed={custom}
          disabled={disabled}
          onClick={() => setDraft(draft === null ? (custom ? value : "") : null)}
        >
          <span className="truncate">{custom ? reactionGlyph(value, format) : cfg.ackCustom}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-foreground aria-pressed:bg-muted"
          aria-pressed={value === ""}
          disabled={disabled}
          onClick={() => select("")}
        >
          {cfg.ackNone}
        </Button>
      </div>
      {draft !== null && (
        <form
          id={`${id}-custom`}
          className="space-y-2 rounded-lg border border-border p-3 md:col-span-2"
          onSubmit={async (event) => {
            event.preventDefault();
            if (normalized && normalized !== value && await onSave(normalized) !== false) {
              setDraft(null);
            }
          }}
        >
          <label htmlFor={`${id}-reaction`} className="text-sm font-medium">{cfg.ackCustom}</label>
          <input
            id={`${id}-reaction`}
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            disabled={disabled}
            maxLength={50}
            placeholder={format === "slack" ? "eyes" : "👀"}
            className="min-h-11 w-full rounded-md border border-border bg-background px-2.5 text-[16px] md:min-h-8 md:text-sm"
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" disabled={disabled} onClick={() => setDraft(null)}>
              {cfg.trustedGuestFullAccessConfirmCancel}
            </Button>
            <Button type="submit" disabled={disabled || !normalized || normalized === value}>
              {cfg.ackSave}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
