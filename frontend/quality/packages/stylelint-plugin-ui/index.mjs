import stylelint from 'stylelint';
import selectorParser from 'postcss-selector-parser';
import {hasLiteralColor, hasOuterFrame, isAccentEdge} from '@brian-made/ui-policy';

const {validateOptions, report} = stylelint.utils;

function inside(node, predicate) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (predicate(parent)) return true;
  }
  return false;
}

function matches(node, predicate) {
  return inside(node, parent => {
    if (parent.type !== 'rule') return false;
    let found = false;
    selectorParser(selectors => {
      selectors.walk(part => {
        if (predicate(part) && !inside(part, p => p.type === 'pseudo' && p.value === ':not')) found = true;
      });
    }).processSync(parent.selector);
    return found;
  });
}

function declarationRule(name, message, violates) {
  const ruleName = `brian-ui/${name}`;
  const rule = primary => (root, result) => {
    if (!validateOptions(result, ruleName, {actual: primary, possible: [true]})) return;
    root.walkDecls(node => {
      const property = node.prop.toLowerCase();
      if (violates(property, node.value, node)) report({result, ruleName, node, message});
    });
  };
  rule.ruleName = ruleName;
  rule.messages = {rejected: message};
  return stylelint.createPlugin(ruleName, rule);
}

const plugins = [
  declarationRule('no-hardcoded-colors', 'Use a semantic color variable, not a literal color.', hasLiteralColor),
  declarationRule('no-focus-ring', 'Show focus with an existing border or neutral fill, not an outer frame.',
    (property, value, node) => hasOuterFrame(property, value) &&
      !inside(node, p => p.type === 'atrule' && p.name === 'media' && /\(\s*forced-colors\s*:\s*active\s*\)/i.test(p.params)) &&
      matches(node, p => p.type === 'pseudo' && /^:focus(?:-visible|-within)?$/.test(p.value))),
  declarationRule('no-accent-card-edge', 'Review possible decorative card edge; use a neutral full border.',
    (property, value, node) => {
      const pseudo = /^background/.test(property) && matches(node, p => p.type === 'pseudo' && /^::?(before|after)$/.test(p.value));
      return isAccentEdge(property, value, pseudo) &&
        matches(node, p => p.type === 'class' && /(?:^|[-_])(?:card|panel)$/i.test(p.value));
    }),
];

export default plugins;
export const recommended = {
  plugins,
  rules: {
    'brian-ui/no-hardcoded-colors': true,
    'brian-ui/no-focus-ring': true,
    'brian-ui/no-accent-card-edge': [true, {severity: 'warning'}],
  },
};

// Optional branding layer. Use ordinary Stylelint rules so projects can supply
// different stacks, radii or scoped overrides without replacing shared checks.
export const useBrian = {
  ...recommended,
  rules: {
    ...recommended.rules,
    'declaration-property-value-allowed-list': [{
      'font-family': ['/^(?:var\\(|inherit$)/', '/system-ui.*PingFang TC.*Microsoft JhengHei.*Noto Sans TC/i'],
      'border-radius': ['/^(?:var\\(|0(?:\\.75rem)?$|50%$|inherit$)/'],
      '--radius': [/^0\.75rem\s*$/],
      '--background': [/^#(?:fff(?:fff)?|191919)\s*$/i],
      '--foreground': [/^#(?:37352f|d4d4d4)\s*$/i],
      '--card': [/^#(?:fff(?:fff)?|1f1f1f)\s*$/i],
      '--accent': [/^#(?:2383e2|529cca)\s*$/i],
      '--border': [/^#(?:ededec|2f2f2f)\s*$/i],
    }, {severity: 'warning'}],
  },
};
