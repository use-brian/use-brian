"use client";

import type { ComponentProps } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Props = Omit<ComponentProps<typeof Select<string>>, "items" | "children"> & {
  items: Record<string, string> | { value: string; label: string }[];
  triggerProps: Pick<ComponentProps<typeof SelectTrigger>, "className" | "size" | "aria-label">;
  placeholder?: ComponentProps<typeof SelectValue>["placeholder"];
};

/** Only for flat, always-available rows. Map keys must be static, non-numeric IDs in menu order. */
export function StaticLabelSelect({ items, triggerProps, placeholder, ...rootProps }: Props) {
  const row = (value: string, label: string) => <SelectItem key={value} value={value}>{label}</SelectItem>;
  return (
    <Select<string> {...rootProps} items={items}>
      <SelectTrigger {...triggerProps}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {Array.isArray(items)
          ? items.map(({ value, label }) => row(value, label))
          : Object.entries(items).map(([value, label]) => row(value, label))}
      </SelectContent>
    </Select>
  );
}
