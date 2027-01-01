import { Root as LabelPrimitive } from '@radix-ui/react-label'

import * as React from 'react'

function Label({ className, ...props }: React.ComponentProps<'label'>) {
  return <LabelPrimitive data-slot="label" className={className} {...props} />
}

export { Label }
