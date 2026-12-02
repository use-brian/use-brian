import { format } from "@/lib/i18n/format";

export function EngagementCounter({
  icon,
  value,
  ariaTemplate,
  metric,
}: {
  icon: React.ReactNode;
  value: number | null;
  /** Localized template with `{count}` and optionally `{metric}`. */
  ariaTemplate: string;
  metric?: string;
}) {
  if (value === null) return null;
  const label = metric === undefined
    ? format(ariaTemplate, { count: value })
    : format(ariaTemplate, { count: value, metric });
  return (
    <span
      className="inline-flex items-center gap-1 tabular-nums"
      aria-label={label}
    >
      <span aria-hidden className="text-muted-foreground/80">
        {icon}
      </span>
      {formatCount(value)}
    </span>
  );
}

export function formatCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}K`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}K`;
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

const COUNTER_ICON_PROPS = {
  width: 14,
  height: 14,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor" as const,
  strokeWidth: 1.7,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export function EyeIcon() {
  return (
    <svg {...COUNTER_ICON_PROPS} aria-hidden>
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export function UsersIcon() {
  return (
    <svg {...COUNTER_ICON_PROPS} aria-hidden>
      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

export function HeartIcon() {
  return (
    <svg {...COUNTER_ICON_PROPS} aria-hidden>
      <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
    </svg>
  );
}

export function CommentIcon() {
  return (
    <svg {...COUNTER_ICON_PROPS} aria-hidden>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}

export function RepostIcon() {
  return (
    <svg {...COUNTER_ICON_PROPS} aria-hidden>
      <polyline points="17 1 21 5 17 9" />
      <path d="M3 11V9a4 4 0 0 1 4-4h14" />
      <polyline points="7 23 3 19 7 15" />
      <path d="M21 13v2a4 4 0 0 1-4 4H3" />
    </svg>
  );
}

export function QuoteIcon() {
  return (
    <svg {...COUNTER_ICON_PROPS} aria-hidden>
      <path d="M3 7a2 2 0 0 1 2-2h6l4 4v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M14 5h5a2 2 0 0 1 2 2v8" />
    </svg>
  );
}

export function ShareIcon() {
  return (
    <svg {...COUNTER_ICON_PROPS} aria-hidden>
      <line x1="22" y1="2" x2="11" y2="13" />
      <polygon points="22 2 15 22 11 13 2 9 22 2" />
    </svg>
  );
}
