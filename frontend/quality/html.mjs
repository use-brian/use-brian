// The upstream ESLint preset sees JSX. Brian v2 renders plain HTML strings.
import { parseFragment } from 'parse5'
import postcss from 'postcss'
import { hasLiteralColor, hasOuterFrame, isAccentEdge } from '@brian-made/ui-policy'

const controls = new Set(['button', 'input', 'textarea', 'dialog', 'details'])
const copy = new Set(['aria-label', 'aria-description', 'placeholder', 'title', 'alt'])
const propertyName = (name) => name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())

export function inspectHTML(html, report) {
  if (!/<[a-z]/i.test(html)) return
  function visit(node) {
    const { tagName: tag, sourceCodeLocation: loc } = node
    if (['script', 'style'].includes(tag)) {
      if (tag === 'style') report('embedded-css', loc, 'Move style blocks to a linted stylesheet.')
      return
    }
    if (tag && loc?.startTag) {
      const attrs = Object.fromEntries(node.attrs.map((a) => [a.name, a.value]))
      const flag = (rule, message, attr) => report(rule, loc.attrs?.[attr] ?? loc.startTag, message)
      if (tag === 'select') flag('no-native-select', 'Use a shared accessible picker.')
      if (controls.has(tag) && attrs.type !== 'hidden')
        flag('prefer-shared-controls', 'Review this raw control for reuse.')
      for (const [key, value] of Object.entries(attrs)) {
        if (copy.has(key) && /\p{L}/u.test(value))
          flag('no-untranslated-copy', 'Review literal UI copy.', key)
        if (['fill', 'stroke', 'color', 'bgcolor'].includes(key) && hasLiteralColor('color', value))
          flag('no-hardcoded-colors', 'Use a semantic color token.', key)
        if (key === 'style') {
          let style
          try {
            style = postcss.parse(value)
          } catch {
            flag('embedded-css', 'Use a static class for complex inline styles.', key)
            continue
          }
          style.walkDecls(({ prop, value }) => {
            if (hasLiteralColor(prop.toLowerCase(), value))
              flag('no-hardcoded-colors', 'Use a semantic color token.', key)
            if (hasOuterFrame(prop, value))
              flag('no-focus-ring', 'Use neutral focus feedback.', key)
            if (/\b(card|panel)\b/.test(attrs.class) && isAccentEdge(prop, value))
              flag('no-accent-card-edge', 'Use a neutral full border.', key)
          })
        }
      }
    } else if (node.nodeName === '#text' && loc && /\p{L}/u.test(node.value)) {
      report('no-untranslated-copy', loc, 'Review literal UI copy.')
    }
    for (const child of node.childNodes ?? []) visit(child)
    if (node.content) visit(node.content)
  }
  visit(parseFragment(html, { sourceCodeLocationInfo: true }))
}

// Keep character offsets stable across holes. Nested literals are visited separately.
export const isWarning = (name) =>
  ['no-untranslated-copy', 'prefer-shared-controls', 'no-accent-card-edge'].includes(name)
export const templateRule = (warning) => ({
  meta: { type: 'problem', schema: [] },
  create(context) {
    const source = context.sourceCode
    function inspect(node, html) {
      const start = node.range[0] + 1
      inspectHTML(
        html,
        (name, loc, message) =>
          isWarning(name) === warning &&
          context.report({
            loc: {
              start: source.getLocFromIndex(start + loc.startOffset),
              end: source.getLocFromIndex(start + loc.endOffset),
            },
            message: name + ' ' + message,
          }),
      )
    }
    return {
      Literal(node) {
        if (typeof node.value === 'string' && /<[a-z]/i.test(node.value))
          inspect(node, source.getText(node).slice(1, -1))
      },
      TemplateLiteral(node) {
        const chunks = node.quasis
        let html = ''
        for (const [i, chunk] of chunks.entries()) {
          if (i) html += '0'.repeat(chunk.range[0] - chunks[i - 1].range[1] + 3)
          html += source.getText(chunk).slice(1, chunk.tail ? -1 : -2)
        }
        inspect(node, html)
      },
      AssignmentExpression(node) {
        const { left, right } = node
        if (warning || left.object?.property?.name !== 'style' || !left.property.name) return
        if (
          typeof right.value === 'string' &&
          hasLiteralColor(propertyName(left.property.name), right.value)
        )
          context.report({
            node: right,
            message: 'no-hardcoded-colors Use a semantic color token.',
          })
      },
    }
  },
})
