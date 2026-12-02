import type { ReactNode } from "react";
import {
  Select,
  SelectContent,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/** Keep trigger labels available before the menu opens. Individual pickers
 * supply their menu rows (which may include extra text or disabled options). */
export function EventOptionSelect({ items, value, onValueChange, disabled, placeholder, children }: {
  items: { value: string; label: string }[];
  value?: string;
  onValueChange: (value: string | null) => void;
  disabled?: boolean;
  placeholder: string;
  children: ReactNode;
}) {
  return (
    <Select items={items} value={value} onValueChange={onValueChange} disabled={disabled}>
      <SelectTrigger className="w-full max-w-md min-h-11 sm:min-h-0 text-[16px] md:text-sm">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>{children}</SelectContent>
    </Select>
  );
}
