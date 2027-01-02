import {isDeepStrictEqual} from 'node:util';

const prefix = 'Record choice:';
const tidy = value => value.replace(/\s+/gu, ' ').trim();
const nonempty = value => typeof value === 'string' && tidy(value).length > 0;

function phrase(value) {
  const escaped = tidy(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, 'u');
}

async function observeCue(locator, control, expected, timeout, conflicting) {
  if (await locator.count() !== 1) return false;
  return locator.evaluate((label, {element, source, conflictingSource}) => {
    const ancestors = [];
    for (let node = label; node; node = node.parentElement) ancestors.push(node);
    const references = name => (element.getAttribute(name) ?? '').split(/\s+/u)
      .map(id => element.getRootNode().getElementById(id)).filter(Boolean);
    const descriptions = references('aria-describedby');
    const described = descriptions.some(node => ancestors.includes(node));
    const labelled = references('aria-labelledby').some(node => ancestors.includes(node));
    const nativeLabel = [...(element.labels ?? [])].some(node => node.contains(label));
    if (!element.contains(label) && !described && !labelled && !nativeLabel) return null;

    const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const text = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || getComputedStyle(parent).visibility !== 'visible') continue;
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
      if (!rects.length) continue;
      const visible = rects.every(rect => {
        if (rect.left < -1 || rect.right > innerWidth + 1 || rect.top < -1 || rect.bottom > innerHeight + 1) return false;
        for (let ancestor = parent; ancestor; ancestor = ancestor.parentElement) {
          const style = getComputedStyle(ancestor);
          if (Number(style.opacity) === 0 || style.contentVisibility === 'hidden' ||
              style.clipPath !== 'none' || style.clip !== 'auto') return false;
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
          const box = ancestor.getBoundingClientRect();
          const left = box.left + ancestor.clientLeft;
          const top = box.top + ancestor.clientTop;
          if (style.overflowX !== 'visible' && (rect.left < left - 1 || rect.right > left + ancestor.clientWidth + 1)) return false;
          if (style.overflowY !== 'visible' && (rect.top < top - 1 || rect.bottom > top + ancestor.clientHeight + 1)) return false;
        }
        return true;
      });
      if (visible) text.push(node.data);
    }
    const visibleText = text.join(' ').replace(/\s+/gu, ' ').trim();
    const conflictingPhrase = conflictingSource ? new RegExp(conflictingSource, 'u') : null;
    if (!new RegExp(source, 'u').test(visibleText) || conflictingPhrase?.test(visibleText)) return null;
    const descriptionText = descriptions.map(node => node.textContent).join(' ').replace(/\s+/gu, ' ').trim();
    return {described: described && !conflictingPhrase?.test(descriptionText)};
  }, {element: control, source: expected.source, conflictingSource: conflicting?.source}, {timeout});
}

async function checkOption(option, other, sharedLabel, timeout) {
  const {control, role, label = control, cue} = option;
  const page = control.page();
  if (cue?.page() !== page || label?.page() !== page || await control.count() !== 1 ||
      await control.and(other.control).count() !== 0 || !await control.isEnabled({timeout})) return false;
  const context = phrase(option.context);
  const otherContext = phrase(other.context);
  const byName = name => control.and(page.getByRole(role, {name})).count();
  if (await control.and(page.getByRole(role)).count() !== 1 || await byName(otherContext) !== 0) return false;
  const handle = await control.elementHandle({timeout});
  try {
    const labelSeen = await observeCue(label, handle, sharedLabel, timeout);
    const contextSeen = await observeCue(cue, handle, context, timeout, otherContext);
    if (!labelSeen || !contextSeen) return false;
    const accessibleLabel = labelSeen.described || await byName(sharedLabel) === 1;
    const accessibleContext = contextSeen.described || await byName(context) === 1;
    return accessibleLabel && accessibleContext;
  } finally {
    await handle.dispose();
  }
}

/** Distinguish two same-name choices, select one, and read back both persisted outcomes. */
export async function assertRecordChoice({
  primaryLabel, selected, alternative, expectedValue, read, submit, retry, verifySelected,
  select = (control, timeout) => control.click({timeout}), timeout = 5_000,
}) {
  const validOption = option => option && nonempty(option.id) && nonempty(option.context) &&
    nonempty(option.role) && option.control && option.cue;
  if (![selected, alternative].every(validOption) || selected.id === alternative.id ||
      tidy(selected.context) === tidy(alternative.context) || !nonempty(primaryLabel) ||
      expectedValue === undefined || typeof read !== 'function' || typeof submit !== 'function' ||
      typeof select !== 'function' || (verifySelected !== undefined && typeof verifySelected !== 'function') || (retry !== undefined && typeof retry !== 'function') ||
      !Number.isFinite(timeout) || timeout <= 0) {
    throw new Error(`${prefix} provide two distinct choices, matching labels, an expected value and a persisted readback`);
  }

  async function readValues(stage) {
    try {
      const records = await read();
      if (!Array.isArray(records) || records.length !== 2) throw new Error();
      const values = new Map(records.map(record => [record.id, structuredClone(record.value)]));
      if (!values.has(selected.id) || !values.has(alternative.id) ||
          values.get(selected.id) === undefined || values.get(alternative.id) === undefined) throw new Error();
      return values;
    } catch {
      throw new Error(`${prefix} read each persisted identity and value ${stage}`);
    }
  }

  const before = await readValues('before selection');
  if (isDeepStrictEqual(before.get(selected.id), expectedValue)) {
    throw new Error(`${prefix} use a fixture with an observable change to the selected record`);
  }
  for (const [option, other, kind] of [[selected, alternative, 'selected'], [alternative, selected, 'alternative']]) {
    let observed = false;
    try {
      observed = await checkOption(option, other, phrase(primaryLabel), timeout);
    } catch {
      // Keep locator details, role names and page text out of diagnostics.
    }
    if (!observed) throw new Error(`${prefix} show the shared label and distinct visible, accessible context for the ${kind} choice before selection`);
  }

  try {
    await select(selected.control, timeout);
  } catch {
    throw new Error(`${prefix} could not select the intended choice`);
  }
  if (verifySelected) {
    try {
      await verifySelected();
    } catch {
      throw new Error(`${prefix} could not verify selected context before submission`);
    }
  }
  try {
    await submit();
  } catch {
    throw new Error(`${prefix} could not submit the intended choice`);
  }
  if (retry) {
    const rejected = await readValues('after the rejected submission');
    if (![selected, alternative].every(({id}) => isDeepStrictEqual(rejected.get(id), before.get(id)))) {
      throw new Error(`${prefix} the rejected submission must leave both persisted values unchanged`);
    }
    try {
      await retry();
    } catch {
      throw new Error(`${prefix} could not correct and retry the rejected submission`);
    }
  }
  const after = await readValues('after confirmation');
  if (!isDeepStrictEqual(after.get(selected.id), expectedValue)) {
    throw new Error(`${prefix} the selected identity does not have the expected persisted value`);
  }
  if (!isDeepStrictEqual(after.get(alternative.id), before.get(alternative.id))) {
    throw new Error(`${prefix} the alternative identity changed unexpectedly`);
  }
}
