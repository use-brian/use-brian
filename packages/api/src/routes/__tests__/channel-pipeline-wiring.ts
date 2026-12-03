import { readFileSync } from 'node:fs'
import ts from 'typescript'

// Match top-level properties of the actual call, not identically named fields
// in a hook, another object literal, or source text following the turn.
export function pipelineProperties(file: string): string[] {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const calls: ts.ObjectLiteralExpression[] = []
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'processChannelMessage') {
      const [argument] = node.arguments
      if (!argument || !ts.isObjectLiteralExpression(argument)) throw new Error(`Unexpected turn in ${file}`)
      calls.push(argument)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  if (calls.length !== 1) throw new Error(`Expected one turn in ${file}, found ${calls.length}`)
  return calls[0].properties.map(property => property.getText(tree))
}

export function serviceSource(file: string) {
  return file === 'slack.ts' || file === 'telegram-byo.ts' ? 'params' : 'options'
}
