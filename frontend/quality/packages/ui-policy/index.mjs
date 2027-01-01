import names from 'color-name';
import parse from 'postcss-value-parser';

// Check color-bearing declarations, not URLs, text, font names or token definitions.
const paint = /^(?:color|fill|stroke|background|border|outline|box-shadow|text-shadow|text-decoration|column-rule|filter|.*-color)(?:-|$)/;
const colorFunction = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|device-cmyk)$/i;

export function hasLiteralColor(property, value) {
  if (property.startsWith('--') || !paint.test(property)) return false;
  let found = false;
  parse(value).walk(node => {
    if (node.type === 'function') {
      if (/^url$/i.test(node.value)) return false;
      if (colorFunction.test(node.value)) found = true;
    }
    if (node.type === 'word' && (/^#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(node.value) ||
        Object.hasOwn(names, node.value.toLowerCase()))) found = true;
  });
  return found;
}

export function hasOuterFrame(property, value) {
  if (property === 'box-shadow') {
    // Separate layers without splitting color functions on their commas.
    const layers = [[]];
    for (const node of parse(value).nodes) {
      if (node.type === 'div' && node.value === ',') layers.push([]);
      else layers.at(-1).push(node);
    }
    return layers.some(layer => !layer.some(n => n.value === 'inset') &&
      layer.some(n => n.type === 'word' && Math.abs(parseFloat(n.value)) > 0));
  }
  return /^(outline|outline-style)$/.test(property) &&
    /\b(?:solid|auto|dashed|dotted|double|ridge|groove|inset|outset)\b/i.test(value) &&
    !parse(value).nodes.some(n => n.type === 'word' && /^(?:0(?:px|rem|em)?|none|transparent)$/i.test(n.value));
}

export function isAccentEdge(property, value, pseudo = false) {
  const directional = /^border-(?:top|bottom|left|right|(?:inline|block)-(?:start|end))(?:-color)?$/;
  const strip = (property === 'box-shadow' && /\binset\b/.test(value)) ||
    (/^background(?:-image|-color)?$/.test(property) && (pseudo || /linear-gradient\(/.test(value)));
  return (directional.test(property) || strip) &&
    (hasLiteralColor(property, value) || /var\(\s*--[\w-]*(?:accent|brand|primary|success|danger|warning|error|info)/i.test(value));
}
