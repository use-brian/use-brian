import { Button as ButtonPrimitive } from '@base-ui/react/button'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from './utils'

// V1's shadcn button, styled by the existing semantic CSS.
const buttonVariants = cva('button', {
  variants: {
    variant: { default: 'primary', outline: 'outline', ghost: 'quiet', destructive: 'danger' },
    size: { default: null, 'icon-sm': 'compact' },
  },
})
function Button({
  className,
  variant = 'outline',
  size = 'default',
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={
        typeof className === 'function'
          ? (state) => cn(buttonVariants({ variant, size }), className(state))
          : cn(buttonVariants({ variant, size }), className)
      }
      {...props}
    />
  )
}

export { Button, buttonVariants }
