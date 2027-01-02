import parser from '@typescript-eslint/parser';
import a11y from 'eslint-plugin-jsx-a11y';
import {hasLiteralColor, isAccentEdge} from '@brian-made/ui-policy';

function rule(message, listeners) {
  return {
    meta: {type: 'problem', schema: [], messages: {violation: message}},
    create(context) {
      return listeners(node => context.report({node, messageId: 'violation'}));
    },
  };
}

function literal(node) {
  if (node?.type === 'JSXExpressionContainer') return literal(node.expression);
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
}

function attribute(element, name) {
  return element.attributes.find(a => a.name?.name === name)?.value;
}

function isCard(element) {
  return /(?:Card|Panel)$/.test(element.name.name) ||
    /(?:^|[\s_-])(?:card|panel)(?:\s|$)/i.test(literal(attribute(element, 'className')) ?? '');
}

function classTokens(node) {
  if (!node) return [];
  switch (node.type) {
    case 'JSXExpressionContainer': return classTokens(node.expression);
    case 'ConditionalExpression': return [...classTokens(node.consequent), ...classTokens(node.alternate)];
    case 'LogicalExpression': return classTokens(node.right);
    case 'CallExpression':
      if (['cn', 'clsx', 'classNames', 'twMerge'].includes(node.callee.name)) return node.arguments.flatMap(classTokens);
      return [];
    case 'ArrayExpression': return node.elements.flatMap(classTokens);
    case 'ObjectExpression': return node.properties.flatMap(p => p.computed ? [] : classTokens(p.key));
    case 'TemplateLiteral': return node.quasis.flatMap(q => q.value.raw.split(/\s+/)).concat(node.expressions.flatMap(classTokens));
    default: return literal(node)?.split(/\s+/) ?? [];
  }
}

// Inspect static JSX class strings and React style objects, not unrelated JS strings.
function styling(message, utility, declaration) {
  return rule(message, report => ({
    JSXAttribute(node) {
      const element = node.parent;
      if (node.name.name === 'className') {
        const tokens = classTokens(node.value);
        for (const token of tokens) {
          const parts = token.split(/:(?![^\[]*\])/);
          const base = parts.pop().replace(/^!|!$/g, '');
          if (!parts.includes('forced-colors') && utility(base, parts, element, tokens)) {
            report(node);
            break;
          }
        }
      }
      const style = node.value?.expression;
      if (!declaration || node.name.name !== 'style' || style?.type !== 'ObjectExpression') return;
      for (const prop of style.properties) {
        if (prop.type !== 'Property' || prop.computed) continue;
        const name = prop.key.name ?? prop.key.value;
        const value = literal(prop.value);
        if (typeof name === 'string' && value && declaration(name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`), value, element)) report(prop);
      }
    },
  }));
}

const palette = /^(?:black|white|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})(?:\/.*)?$/;
function literalUtility(base) {
  const match = /^(?:text|bg|border(?:-[xytrblse])?|ring(?:-offset)?|outline|shadow|from|via|to|fill|stroke|accent|decoration|placeholder|caret)-(.+)$/.exec(base);
  if (!match) return false;
  const color = match[1];
  return palette.test(color) || (color.startsWith('[') && hasLiteralColor('color', color.slice(1, color.lastIndexOf(']')).replaceAll('_', ' ')));
}

const rules = {
  'no-native-select': rule('Use a shared accessible picker instead of an OS-rendered select.', report => ({
    JSXOpeningElement(node) { if (node.name.name === 'select') report(node); },
  })),
  'prefer-shared-controls': rule('Use the project’s shared control or implement it inside the primitive layer.', report => ({
    JSXOpeningElement(node) {
      const tag = node.name.name;
      if (tag === 'input' && literal(attribute(node, 'type')) === 'hidden') return;
      if (['button', 'input', 'textarea', 'dialog', 'details'].includes(tag)) report(node);
    },
  })),
  'no-untranslated-copy': rule('Move user-facing copy to the translation catalog.', report => {
    function check(node, text) { if (text && /\p{L}/u.test(text)) report(node); }
    return {
      JSXText(node) { check(node, node.value); },
      JSXExpressionContainer(node) {
        if (['JSXElement', 'JSXFragment'].includes(node.parent.type)) check(node, literal(node));
      },
      JSXAttribute(node) {
        if (['alt', 'aria-label', 'aria-description', 'placeholder', 'title'].includes(node.name.name)) check(node, literal(node.value));
      },
    };
  }),
  'no-hardcoded-colors': styling('Use a semantic color token.', literalUtility, hasLiteralColor),
  'no-focus-ring': styling('Use a visible border or surface change for focus, not an outer frame.', (base, variants) =>
    variants.some(v => ['focus', 'focus-visible', 'focus-within'].includes(v)) &&
    /^(?:ring|outline|shadow)(?:-(?:[1-9]\d*|xs|sm|md|lg|xl|\dxl|solid|dotted|dashed|double|\[[1-9][\d.]*px\]))?$/.test(base)),
  'no-accent-card-edge': styling('Avoid accent strips on cards and panels.',
    (base, _, element, tokens) => (isCard(element) || tokens.includes('card') || tokens.includes('panel')) && /^border-[trblse]-/.test(base) &&
      (literalUtility(base) || /-(?:accent|primary|brand|danger|success|warning)(?:-|$)/.test(base)),
    (property, value, element) => isCard(element) && isAccentEdge(property, value)),
};

const plugin = {meta: {name: '@brian-made/eslint-plugin-ui'}, rules};
export const recommended = {
  name: 'brian-ui/recommended',
  files: ['**/*.{js,jsx,mjs,ts,tsx}'],
  languageOptions: {parser, parserOptions: {ecmaFeatures: {jsx: true}}},
  plugins: {'brian-ui': plugin, 'jsx-a11y': a11y},
  rules: {
    ...a11y.flatConfigs.recommended.rules,
    'brian-ui/no-native-select': 'error',
    'brian-ui/prefer-shared-controls': 'warn',
    'brian-ui/no-untranslated-copy': 'warn',
    'brian-ui/no-hardcoded-colors': 'error',
    'brian-ui/no-focus-ring': 'error',
    'brian-ui/no-accent-card-edge': 'warn',
  },
};
export default plugin;
