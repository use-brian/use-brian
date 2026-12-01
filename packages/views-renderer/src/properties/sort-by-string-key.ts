import type { A2UIRowValue } from '../types.js'
import type { PropertyModule } from './types.js'

export function sortByStringKey(key: (value: A2UIRowValue) => string | null): PropertyModule['sortFn'] {
  return function sortFn(a, b) {
    const ak = key(a)
    const bk = key(b)
    if (ak === bk) return 0
    if (ak === null) return 1
    if (bk === null) return -1
    return ak.localeCompare(bk)
  }
}
