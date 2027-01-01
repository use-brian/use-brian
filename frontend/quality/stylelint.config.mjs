import { useBrian } from '@brian-made/stylelint-plugin-ui'

// In v1 the brand blue is --primary. --accent is the neutral hover surface.
// v2's 14px root uses a 12px radius for the same physical size.
const allowed = 'declaration-property-value-allowed-list'
const [tokens, severity] = useBrian.rules[allowed]
export default {
  ...useBrian,
  rules: {
    ...useBrian.rules,
    [allowed]: [
      {
        ...tokens,
        '--radius': [/^12px\s*$/],
        '--primary': tokens['--accent'],
        '--accent': [/^#(?:efefee|2f2f2f)\s*$/i],
      },
      severity,
    ],
  },
}
