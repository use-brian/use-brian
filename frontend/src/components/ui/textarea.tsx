import TextareaAutosize from 'react-textarea-autosize'
import * as React from 'react'

function Textarea({ className, rows, ...props }: React.ComponentProps<typeof TextareaAutosize>) {
  return <TextareaAutosize minRows={rows} data-slot="textarea" className={className} {...props} />
}

export { Textarea }
