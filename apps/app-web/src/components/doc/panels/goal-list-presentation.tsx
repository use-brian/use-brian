import type { ReactNode } from "react";
import { Skeleton } from "@/components/skeleton";
import { cn } from "@/lib/utils";

/** Cold-cache rows for the list column (N4) - the row recipe's geometry. */
export function ListRowsSkeleton() {
  return (
    <div className="flex-1 min-h-0 overflow-hidden px-3 py-3 flex flex-col gap-1.5" aria-busy>
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="rounded-md border border-border bg-card px-3 py-2.5 flex flex-col gap-2">
          <Skeleton className="h-3.5" style={{ width: `${48 + ((i * 17) % 40)}%` }} />
          <Skeleton className="h-3 w-24" />
        </div>
      ))}
    </div>
  );
}

export function SelectableGoalRow({ selected, onSelect, children }: {
  selected: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={cn(
          "w-full text-left rounded-md border px-3 py-2.5 flex flex-col gap-1.5 transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          selected
            ? "border-primary/40 bg-primary/5"
            : "border-border bg-card hover:bg-accent/40",
        )}
      >
        {children}
      </button>
    </li>
  );
}

/** The panels supply their own empty-state copy and icon paths. */
export function GoalListEmptyState({ title, body, children }: {
  title: string;
  body: string;
  children: ReactNode;
}) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center text-center gap-3 px-6">
      <svg
        width="40"
        height="40"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        className="text-muted-foreground/40"
      >
        {children}
      </svg>
      <div className="font-medium">{title}</div>
      <p className="text-sm text-muted-foreground max-w-md">{body}</p>
    </div>
  );
}
