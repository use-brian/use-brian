import { recommended } from '@brian-made/eslint-plugin-ui'
import { templateRule } from './html.mjs'
export const files = ['src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}']
export default [
  { ...recommended, files },
  {
    files,
    linterOptions: { noInlineConfig: true },
    plugins: {
      'brian-html': { rules: { markup: templateRule(false), review: templateRule(true) } },
    },
    rules: { 'brian-html/markup': 'error', 'brian-html/review': 'warn' },
  },
]
