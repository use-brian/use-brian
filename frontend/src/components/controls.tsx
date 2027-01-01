import type { ReactNode } from 'react'
import { icon } from './icon'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './ui/select'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'

export type Choice = { value: string; label: string; group?: string }
type PickerProps = {
  options: Choice[]
  label: string
  name?: string
  value?: string
  initial?: string
  className?: string
  disabled?: boolean
  required?: boolean
  onChange?: (value: string) => void
}
export function Picker({
  options,
  label,
  name,
  value,
  initial,
  className,
  disabled,
  required,
  onChange,
}: PickerProps) {
  return (
    <Select<string>
      items={options}
      name={name}
      required={required}
      disabled={disabled}
      value={value}
      defaultValue={value === undefined ? (initial ?? options[0]?.value) : undefined}
      onValueChange={(v) => {
        if (v !== null) onChange?.(v)
      }}
    >
      <SelectTrigger aria-label={label} className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            <span>{o.label}</span>
            {o.group && <small>{o.group}</small>}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
export function Disclosure({
  children,
  title,
  open = false,
  className,
}: {
  children: ReactNode
  title: ReactNode
  open?: boolean
  className?: string
}) {
  return (
    <Collapsible className={className} defaultOpen={open}>
      <CollapsibleTrigger className="disclosure">
        {icon('right')}
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted>{children}</CollapsibleContent>
    </Collapsible>
  )
}
