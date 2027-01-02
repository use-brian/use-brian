// Keep the durable diagnostic small and independent of axe's raw DOM data.
const maxRules = 128;
const maxDepth = 32;
const maxOrdinal = 65_535;
const reasons = ['bgOverlap', 'nonBmp', 'other'];
const invalid = 'Invalid axe incomplete diagnostics';

const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const positiveCount = value => Number.isSafeInteger(value) && value > 0;
const ruleId = value => typeof value === 'string' && value.length <= 64 && value === value.trim() &&
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
const examplePath = value => value === null || Array.isArray(value) && value.length <= maxDepth &&
  [...value].every(index => positiveCount(index) && index <= maxOrdinal);

export function validateAxeIncomplete(rows) {
  if (!Array.isArray(rows) || rows.length > maxRules) throw Error(invalid);
  const seen = new Set();
  for (const row of rows) {
    if (!keys(row, ['rule', 'nodes', 'reasons']) || !ruleId(row.rule) ||
        seen.has(row.rule) || !positiveCount(row.nodes)) throw Error(invalid);
    seen.add(row.rule);
    if (!row.reasons || typeof row.reasons !== 'object' || Array.isArray(row.reasons)) throw Error(invalid);
    let remaining = row.nodes;
    for (const [reason, summary] of Object.entries(row.reasons)) {
      if (!reasons.includes(reason) || !keys(summary, ['nodes', 'example']) ||
          !positiveCount(summary.nodes) || summary.nodes > row.nodes || !examplePath(summary.example)) {
        throw Error(invalid);
      }
      remaining -= summary.nodes;
    }
    if (remaining > 0) throw Error(invalid);
  }
}

export async function summarizeAxeIncomplete(page, incomplete) {
  if (!Array.isArray(incomplete) || incomplete.length > maxRules) throw Error(invalid);
  const examples = [];
  const rows = incomplete.map(item => {
    if (!ruleId(item?.id) || !Array.isArray(item.nodes) || !item.nodes.length) throw Error(invalid);
    const buckets = new Map();
    for (const node of item.nodes) {
      if (!node || ![node.any, node.all, node.none].every(Array.isArray)) throw Error(invalid);
      const codes = new Set();
      for (const check of [...node.any, ...node.all, ...node.none]) {
        const code = check?.data?.messageKey;
        if (code === 'bgOverlap' || code === 'nonBmp') codes.add(code);
      }
      if (!codes.size) codes.add('other');
      for (const code of codes) {
        const bucket = buckets.get(code) ?? {summary: {nodes: 0, example: null}, selector: null};
        bucket.summary.nodes++;
        const [target] = Array.isArray(node.target) ? node.target : [];
        if (!bucket.selector && node.target?.length === 1 && typeof target === 'string' &&
            target.length > 0 && target.length <= 2048) bucket.selector = target;
        buckets.set(code, bucket);
      }
    }
    for (const {selector, summary} of buckets.values()) {
      if (selector) examples.push({selector, summary});
    }
    return {rule: item.id, nodes: item.nodes.length, reasons: Object.fromEntries(
      [...buckets].map(([code, {summary}]) => [code, summary]),
    )};
  });
  if (examples.length) {
    let paths;
    try {
      // Selectors stay inside this evaluation and are passed as data.
      paths = await page.evaluate(({selectors, maxDepth, maxOrdinal}) => selectors.map(selector => {
        let matches;
        try {
          matches = document.querySelectorAll(selector);
        } catch {
          return null;
        }
        if (matches.length !== 1 || matches[0].matches('iframe, frame')) return null;
        const path = [];
        for (let element = matches[0]; element !== document.documentElement; element = element.parentElement) {
          if (!element?.parentElement || path.length >= maxDepth) return null;
          let ordinal = 1;
          for (let sibling = element.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
            if (++ordinal > maxOrdinal) return null;
          }
          path.push(ordinal);
        }
        return path.reverse();
      }), {selectors: examples.map(({selector}) => selector), maxDepth, maxOrdinal});
    } catch {
      throw Error('Axe incomplete examples could not be measured');
    }
    if (!Array.isArray(paths) || paths.length !== examples.length) throw Error(invalid);
    for (const [index, {summary}] of examples.entries()) summary.example = paths[index];
  }
  validateAxeIncomplete(rows);
  return rows;
}
