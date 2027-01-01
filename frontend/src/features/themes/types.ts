// Core palette contract from Use Brian v1. Go validates the seed at the API boundary.
export const CORE_TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'accent-2',
  'destructive',
  'border',
  'input',
  'ring',
  'sidebar',
  'sidebar-foreground',
  'sidebar-primary',
  'sidebar-primary-foreground',
  'sidebar-accent',
  'sidebar-accent-foreground',
  'sidebar-border',
  'sidebar-ring',
] as const

export type CoreToken = (typeof CORE_TOKENS)[number]

/** A full set of concrete colours for one mode — every {@link CORE_TOKENS} key. */
export type ThemeTokens = Record<CoreToken, string>

/** Light + dark token sets. */
export type CustomThemePayload = {
  light: ThemeTokens
  dark: ThemeTokens
}

export type ThemeSeed = {
  name: string
  description?: string
  primary: string
  accent: string
  neutral: string
  appearance: 'light' | 'dark'
  mood: 'muted' | 'vivid' | 'dark' | 'light'
}
