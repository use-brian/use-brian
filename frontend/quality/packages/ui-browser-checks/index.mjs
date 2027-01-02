import {AxeBuilder} from '@axe-core/playwright';
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {summarizeAxeIncomplete} from './axe-review.mjs';
import {checkConfirmationReach} from './confirmation.mjs';
import {checkDeferredFocus} from './deferred.mjs';
import {checkResponsiveDraft} from './reflow.mjs';
import {checkSubmitRecoveryReach, checkUncertainSubmitRecovery} from './uncertain-submit-recovery.mjs';

export {validateAxeIncomplete} from './axe-review.mjs';
export {assertPersistedEffects} from './history.mjs';
export {assertRejectedSubmitFocus} from './rejected-submit-focus.mjs';
export {assertTouchReach} from './touch.mjs';

export const widths = [1366, 1440, 390, 320];
const controls = [
  'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
  ...['button', 'link', 'switch', 'checkbox', 'radio', 'combobox', 'tab', 'menuitem', 'slider'].map(role => `[role="${role}"]`),
].join(',');

// Call after settling the intended state. Don't include page text or axe's HTML
// fragments in reports: callers may be running against private records.
export async function inspectPage(page, {targets = controls, minimum = 44, includeAxeIncomplete = false} = {}) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const issues = await page.evaluate(({targets, minimum}) => {
    const issues = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) issues.push(`page-overflow: ${root.scrollWidth} > ${root.clientWidth}px`);
    for (const [index, el] of document.querySelectorAll(targets).entries()) {
      if (!el.checkVisibility({opacityProperty: true, visibilityProperty: true}) || el.closest('[inert]')) continue;
      const {width, height} = el.getBoundingClientRect();
      if (width < minimum || height < minimum) issues.push(`touch-target: ${el.localName} (target ${index + 1}) ${width}×${height}px; expected at least ${minimum}×${minimum}px`);
    }
    return issues;
  }, {targets, minimum});
  const result = await new AxeBuilder({page}).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const summarize = item => `axe/${item.id}: ${item.help} (${item.nodes.length} nodes)`;
  const report = {issues: issues.concat(result.violations.map(summarize)), review: result.incomplete.map(summarize)};
  if (includeAxeIncomplete === true) {
    return {...report, axeIncomplete: await summarizeAxeIncomplete(page, result.incomplete)};
  }
  return report;
}

// Read a settled main-document control before any action that could scroll it.
// Hit tests sample the clickable surface; separate review covers visual detail.
export async function assertInitialReach(locator, {minimum} = {}) {
  if (!Number.isFinite(minimum) || minimum < 0) {
    throw new Error('Initial reach: provide a nonnegative minimum in CSS pixels');
  }
  let result;
  try {
    if (await locator.count() === 1) {
      result = !await locator.isEnabled({timeout: 1000}) ? {issue: 'the control is disabled'} :
        await locator.evaluate(async (el, minimum) => {
          if (window !== window.top) return {issue: 'measure a control in the main document'};
          if (!el.checkVisibility({opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true})) {
            return {issue: 'the control is hidden'};
          }
          if (el instanceof HTMLLabelElement && el.control?.matches(':disabled')) {
            return {issue: 'the labeled control is disabled'};
          }
          const view = window.visualViewport;
          const viewport = {width: view.width, height: view.height};
          const bounds = el.getBoundingClientRect();
          const {width, height} = bounds;
          const x = bounds.left - view.offsetLeft;
          const y = bounds.top - view.offsetTop;
          if (x < 0 || y < 0 || width > viewport.width - x || height > viewport.height - y) {
            return {issue: `place the whole control inside the viewport before scrolling (${width} × ${height} at ${x}, ${y} in ${viewport.width} × ${viewport.height} CSS px)`};
          }
          const rects = Array.from(el.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0);
          const target = rects.find(rect => rect.width >= minimum && rect.height >= minimum);
          if (!target) {
            return {issue: minimum ? `provide at least ${minimum} × ${minimum} CSS px in one hit area (overall bounds ${width} × ${height})` : 'render a control with positive dimensions'};
          }

          // Intersection geometry accounts for clipping by nested scrollports.
          const intersection = await new Promise(resolve => {
            const observer = new IntersectionObserver(([entry]) => {
              clearTimeout(timer);
              observer.disconnect();
              resolve(entry);
            });
            const timer = setTimeout(() => {
              observer.disconnect();
              resolve(null);
            }, 1000);
            observer.observe(el);
          });
          if (!intersection) return {issue: 'control clipping could not be measured'};
          // Compare clipping in one frame. A moving control invalidates
          // the initial coordinates even if it stayed fully visible.
          const differs = (a, b) => ['top', 'left', 'bottom', 'right'].some(edge => Math.abs(a[edge] - b[edge]) > 1 / 64);
          if (differs(intersection.boundingClientRect, intersection.intersectionRect)) {
            return {issue: 'the control is clipped by its container'};
          }
          if (differs(bounds, intersection.boundingClientRect) || differs(bounds, el.getBoundingClientRect())) {
            return {issue: 'the control moved during measurement. Wait for the transition to finish and recheck before scrolling'};
          }

          const root = el.getRootNode();
          const belongsTo = (node, owner) => {
            for (; node; node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host) {
              if (node === owner) return true;
            }
            return false;
          };
          // Include edge midpoints to catch narrow sticky bars. Outside the two
          // center lines a rounded corner may legitimately miss the control.
          const offsets = size => {
            const inset = Math.min(1, size / 2);
            return [size / 2, inset, size - inset, size * 0.1, size * 0.25, size * 0.75, size * 0.9];
          };
          for (const rect of rects) {
            const xs = offsets(rect.width);
            const ys = offsets(rect.height);
            for (const dx of xs) {
              for (const dy of ys) {
                const px = rect.left + dx;
                const py = rect.top + dy;
                const stack = root.elementsFromPoint(px, py);
                if (!stack.some(hit => belongsTo(hit, el))) {
                  if (rect === target && dx === xs[0] && dy === ys[0]) {
                    return {issue: 'the center of the control cannot receive pointer input'};
                  }
                  if (rect === target && minimum > 0 && (dx === xs[0] || dy === ys[0])) {
                    return {issue: 'the hit area does not reach the edges of the control'};
                  }
                  continue;
                }
                const covered = {issue: `another element covers the control near ${Math.round(dx)}, ${Math.round(dy)} CSS px from its top left`};
                if (!belongsTo(stack[0], el)) return covered;
                for (let host = root.host; host; host = host.getRootNode().host) {
                  if (!belongsTo(host.getRootNode().elementFromPoint(px, py), host)) return covered;
                }
              }
            }
          }
          // A multi-line link's overall center can fall between lines.
          return {viewport, initial: {
            x: target.left - view.offsetLeft, y: target.top - view.offsetTop,
            width: target.width, height: target.height, uncovered: true,
          }};
        }, minimum, {timeout: 1000});
    }
  } catch {
    // Locator and browser errors can contain selectors or confidential DOM text.
    throw new Error('Initial reach: browser measurement failed for the settled control');
  }
  if (!result) throw new Error('Initial reach: use a locator that resolves to one settled control');
  if (result.issue) throw new Error(`Initial reach: ${result.issue}`);
  return result;
}

export function assertDeferredFocus(options) {
  return checkDeferredFocus(options, assertInitialReach);
}

export function assertSubmitRecoveryReach(options) {
  return checkSubmitRecoveryReach(options, assertInitialReach);
}

export function assertUncertainSubmitRecovery(options) {
  return checkUncertainSubmitRecovery(options, assertInitialReach);
}

// A mounted panel with an aria-expanded trigger. Measure the panel itself,
// not the presence of a transition declaration or an animated chevron.
export async function checkDisclosure(trigger, panel) {
  const reduced = await panel.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'Start with the disclosure collapsed');
  const closed = await panel.evaluate(el => el.getBoundingClientRect().height);
  let before = closed;
  for (const open of [true, false]) {
    const action = open ? 'opening' : 'closing';
    // Start before Enter so the observation includes changes during locator waits.
    const observation = await panel.evaluateHandle((el, reduced) => {
      const heights = new Set();
      const observer = new ResizeObserver(() => heights.add(el.getBoundingClientRect().height));
      if (!reduced) observer.observe(el, {box: 'border-box'});
      // A locator can finish waiting after getAnimations() has dropped a
      // completed transition. Keep its timing even under reduced motion.
      const motions = new Set();
      const sample = () => {
        for (const animation of el.getAnimations()) {
          if (!motions.has(animation) && animation.effect.getKeyframes().some(frame =>
            ['height', 'maxHeight', 'blockSize', 'gridTemplateRows', 'clipPath', 'transform', 'opacity'].some(key => key in frame))) {
            motions.add(animation);
          }
        }
      };
      const tick = () => {
        sample();
        frame = requestAnimationFrame(tick);
      };
      let frame = requestAnimationFrame(tick);
      return {
        el, heights,
        collect() {
          cancelAnimationFrame(frame);
          sample();
          return [...motions];
        },
        disconnect() {
          cancelAnimationFrame(frame);
          observer.disconnect();
        },
      };
    }, reduced);
    let result;
    try {
      await trigger.press('Enter');
      await trigger.and(trigger.page().locator(`[aria-expanded="${open}"]`)).waitFor({timeout: 2000});
      result = await observation.evaluate(async ({el, heights, collect}) => {
        const motions = collect();
        const duration = Math.max(0, ...motions.map(a => a.effect.getComputedTiming().endTime));
        if (duration <= 2000 && motions.length) {
          let timeout;
          try {
            await Promise.race([
              Promise.all(motions.map(a => a.finished)),
              new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error('Panel motion did not finish')), 2500);
              }),
            ]);
          } finally {
            clearTimeout(timeout);
          }
        }
        return {duration, after: el.getBoundingClientRect().height, heights: [...heights]};
      });
    } finally {
      await observation.evaluate(({disconnect}) => disconnect()).catch(() => {});
      await observation.dispose();
    }
    const {duration, after, heights} = result;
    assert.ok(reduced ? duration <= 50 : duration > 0 && duration <= 2000, `${action}: unexpected ${duration}ms panel motion (reduced=${reduced})`);
    if (open) assert.ok(after > closed, 'Panel did not expand');
    else assert.equal(after, closed, 'Panel did not return to its initial height');
    if (!reduced) {
      const low = Math.min(before, after);
      const high = Math.max(before, after);
      const intermediate = heights.filter(height => low < height && height < high).length;
      assert.ok(intermediate >= 2, `${action}: panel height ${before}px to ${after}px had ${intermediate} distinct intermediate height${intermediate === 1 ? '' : 's'}; need at least 2 to verify a gradual height change`);
    }
    before = after;
  }
}

const draftSections = ['fields', 'effects'];
const isRecord = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const draftKey = (section, key) => `${section}[${JSON.stringify(key)}]`;

async function readDraft(reader, phase) {
  let snapshot;
  try {
    snapshot = structuredClone(typeof reader === 'function' ? await reader() : reader);
  } catch {
    throw new Error(`Draft transition: ${phase} readback failed`);
  }
  if (!isRecord(snapshot) || snapshot.scope == null || snapshot.scope === '') {
    throw new Error(`Draft transition: ${phase} scope is missing`);
  }
  const {scope, fields, effects = {}} = snapshot;
  if (!isRecord(fields) || !isRecord(effects)) {
    throw new Error(`Draft transition: ${phase} fields and effects must be keyed records`);
  }
  return {scope, fields, effects};
}

const nonblank = value => typeof value === 'string' && value.trim() !== '';

function rowRequirements(requiredRows) {
  if (requiredRows === undefined) return [];
  if (!isRecord(requiredRows) || !Object.keys(requiredRows).length) {
    throw new Error('Draft transition: requiredRows must name at least one row collection');
  }
  return Object.entries(requiredRows).map(([key, rule]) => {
    const names = Array.isArray(rule?.fields) ? [...rule.fields] : [];
    if (!nonblank(key) || !isRecord(rule) || !nonblank(rule.id) || !names.length ||
        !names.every(nonblank) || new Set([rule.id, ...names]).size !== names.length + 1) {
      throw new Error('Draft transition: each requiredRows entry needs a distinct id and one or more unique field names');
    }
    return {key, id: rule.id, names};
  });
}

// An empty collection cannot exercise preservation. An explicit save or cancel
// may clear it, but the readback must still contain the array.
function checkDraftRows(requirements, fields, phase) {
  for (const {key, id, names} of requirements) {
    const label = `Draft transition: ${phase} ${draftKey('fields', key)}`;
    const rows = fields[key];
    if (!Array.isArray(rows) || (phase === 'before' && !rows.length)) {
      const expected = phase === 'before' ? 'a nonempty array' : 'an array';
      throw new Error(`${label} must be ${expected}`);
    }
    const seen = new Set();
    for (const [index, row] of rows.entries()) {
      const at = `${label} row ${index + 1}`;
      if (!isRecord(row)) throw new Error(`${at} must be a record`);
      const identity = row[id];
      if (!nonblank(identity) && !Number.isFinite(identity)) {
        throw new Error(`${at} needs a nonblank string or finite number as its identity`);
      }
      if (seen.has(identity)) throw new Error(`${at} has a duplicate identity`);
      seen.add(identity);
      for (const name of names) {
        if (!Object.hasOwn(row, name) || row[name] === undefined) {
          throw new Error(`${at} is missing ${JSON.stringify(name)}`);
        }
      }
    }
  }
}

// Read the record or editor identity and named field values from the settled UI.
// Optional effects can include a write counter and persisted readback. Use static
// diagnostic keys. undefined means missing; null is a deliberate observed value.
// For an explicit save or cancel, list the exact semantic changes expected after
// the user's action. Values outside that list must still be preserved.
export async function assertDraftTransition({before, action, after, intent = 'preserve', expectedAfter, requiredRows}) {
  if (!['preserve', 'save', 'cancel'].includes(intent)) {
    throw new Error('Draft transition: invalid intent');
  }
  if (intent === 'preserve' && expectedAfter !== undefined) {
    throw new Error('Draft transition: expectedAfter requires explicit save or cancel intent');
  }

  const requirements = rowRequirements(requiredRows);
  const initial = await readDraft(before, 'before');
  checkDraftRows(requirements, initial.fields, 'before');
  if (!Object.keys(initial.fields).length) {
    throw new Error('Draft transition: select at least one field to read back');
  }
  const expected = {fields: initial.fields, effects: initial.effects};
  if (intent !== 'preserve') {
    if (!isRecord(expectedAfter) || Object.keys(expectedAfter).some(key => !draftSections.includes(key))) {
      throw new Error('Draft transition: explicit intent requires expected fields or effects');
    }
    let selected = 0;
    for (const section of draftSections) {
      if (!Object.hasOwn(expectedAfter, section)) continue;
      const overrides = expectedAfter[section];
      if (!isRecord(overrides)) {
        throw new Error(`Draft transition: expected ${section} must be a keyed record`);
      }
      for (const [key, value] of Object.entries(overrides)) {
        if (initial[section][key] === undefined || !Object.hasOwn(initial[section], key)) {
          throw new Error(`Draft transition: expected ${draftKey(section, key)} has no before readback`);
        }
        if (value === undefined) {
          throw new Error(`Draft transition: expected ${draftKey(section, key)} is missing`);
        }
        try {
          expected[section] = {...expected[section], [key]: structuredClone(value)};
        } catch {
          throw new Error(`Draft transition: expected ${draftKey(section, key)} is not comparable`);
        }
        selected++;
      }
    }
    checkDraftRows(requirements, expected.fields, 'expected');
    if (!selected) {
      throw new Error('Draft transition: explicit intent requires expected fields or effects');
    }
  }

  for (const section of draftSections) {
    for (const [key, value] of Object.entries(initial[section])) {
      if (value === undefined) {
        throw new Error(`Draft transition: before ${draftKey(section, key)} is missing`);
      }
    }
  }
  if (action !== undefined) {
    try {
      await action();
    } catch {
      throw new Error('Draft transition: action failed');
    }
  }
  const actual = await readDraft(after, 'after');
  checkDraftRows(requirements, actual.fields, 'after');
  const differences = [];
  if (!isDeepStrictEqual(initial.scope, actual.scope)) differences.push('scope changed');
  for (const section of draftSections) {
    for (const [key, value] of Object.entries(expected[section])) {
      const label = draftKey(section, key);
      if (!Object.hasOwn(actual[section], key) || actual[section][key] === undefined) {
        differences.push(`${label} missing after the action`);
      } else if (!isDeepStrictEqual(value, actual[section][key])) {
        differences.push(`${label} changed unexpectedly`);
      }
    }
    for (const key of Object.keys(actual[section])) {
      if (!Object.hasOwn(expected[section], key)) {
        differences.push(`${draftKey(section, key)} unexpectedly appeared after the action`);
      }
    }
  }
  if (differences.length) {
    throw new Error(`Draft transition: ${differences.join(', ')}`);
  }
}

// Inspect a local, settled edit without submitting the owning form.
export async function assertBoundedDateCorrection({field, boundary, limit, outside, message, action}) {
  const prefix = 'Bounded date correction:';
  const isoDate = /^\d{4}-\d{2}-\d{2}$/u;
  const validDateString = value => typeof value === 'string' && isoDate.test(value);
  if (!['min', 'max'].includes(boundary) || !validDateString(limit) || !validDateString(outside) ||
      !(boundary === 'min' ? outside < limit : outside > limit)) {
    throw new Error(`${prefix} supply an inclusive ISO date limit and a date outside the selected bound`);
  }
  if (message === undefined ? !action : typeof message !== 'string' || !message.trim()) {
    throw new Error(`${prefix} supply a localized correction message, a confirmation action, or both`);
  }

  async function inspect(value, previousMessageId) {
    try {
      await field.fill(value);
      await field.blur();
      return await field.evaluate((input, {boundary, limit, value, message, previousMessageId}) => {
        const state = {
          native: input instanceof HTMLInputElement && input.type === 'date' && input.willValidate,
          expectedLimit: input.getAttribute(boundary) === limit,
          valueRetained: input.value === value,
          inRange: input.validity.valid,
          outside: boundary === 'min' ? input.validity.rangeUnderflow : input.validity.rangeOverflow,
        };
        if (message === undefined) return state;
        const root = input.getRootNode();
        const dom = {
          normalize(text) { return text.trim().replace(/\s+/gu, ' '); },
          byId(id) { return Array.from(root.querySelectorAll('#' + CSS.escape(id))); },
          matches(el) {
            return dom.normalize(el.textContent) === dom.normalize(message) ||
              typeof el.innerText === 'string' && dom.normalize(el.innerText) === dom.normalize(message);
          },
          visible(el) {
            let box = el;
            while (box && getComputedStyle(box).display === 'contents') box = box.parentElement;
            return box?.checkVisibility({opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true}) &&
              !el.closest('[aria-hidden="true"],[inert]');
          },
          clips(owner, rect) {
            for (let el = owner; el; el = el.parentElement) {
              const {display, overflowX, overflowY} = getComputedStyle(el);
              if (display === 'inline' || display === 'contents' || overflowX === 'visible' && overflowY === 'visible') continue;
              const box = el.getBoundingClientRect();
              const left = box.left + el.clientLeft;
              const top = box.top + el.clientTop;
              // Allow fractional font geometry at a scrollport edge.
              if (overflowX !== 'visible' && (rect.left < left - 1 || rect.right > left + el.clientWidth + 1) ||
                  overflowY !== 'visible' && (rect.top < top - 1 || rect.bottom > top + el.clientHeight + 1)) return true;
            }
            return false;
          },
        };
        const ids = new Set(['aria-describedby', 'aria-errormessage'].flatMap(attr =>
          (input.getAttribute(attr) ?? '').trim().split(/\s+/u).filter(Boolean)));
        const notes = [...ids].flatMap(dom.byId).filter(dom.matches);
        const note = notes.length === 1 && dom.byId(notes[0].id).length === 1 ? notes[0] : null;
        const hasInvalidState = input.getAttribute('aria-invalid') === 'true';
        const stale = previousMessageId && dom.byId(previousMessageId).some(el => dom.matches(el) && dom.visible(el));
        if (!note || !dom.visible(note) || dom.normalize(note.innerText ?? '') !== dom.normalize(message)) {
          return {...state, hasInvalidState, stale, associated: notes.length > 0, messageId: note?.id, shown: false};
        }

        // Sample the rendered text runs before scrolling the correction into view.
        const document = input.ownerDocument;
        const range = document.createRange();
        const walker = document.createTreeWalker(note, NodeFilter.SHOW_TEXT);
        const view = document.defaultView.visualViewport;
        const textRuns = [];
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          if (!text.data.trim() || !dom.visible(text.parentElement)) continue;
          range.selectNodeContents(text);
          for (const rect of range.getClientRects()) {
            if (rect.width > 0 && rect.height > 0) textRuns.push({rect, owner: text.parentElement});
          }
        }
        const shown = textRuns.length > 0 && textRuns.every(({rect, owner}) => {
          if (rect.left < view.offsetLeft || rect.right > view.offsetLeft + view.width ||
              rect.top < view.offsetTop || rect.bottom > view.offsetTop + view.height || dom.clips(owner, rect)) return false;
          const middle = rect.top + rect.height / 2;
          const acceptsPointer = getComputedStyle(owner).pointerEvents !== 'none';
          return [0.1, 0.5, 0.9].every(fraction => {
            const hit = root.elementFromPoint(rect.left + rect.width * fraction, middle);
            return hit && (note.contains(hit) || !acceptsPointer && hit.contains(owner));
          });
        });
        return {...state, hasInvalidState, stale, associated: true, messageId: note.id, shown};
      }, {boundary, limit, value, message, previousMessageId});
    } catch {
      throw new Error(`${prefix} could not edit and inspect the settled field`);
    }
  }

  async function actionEnabled() {
    try {
      if (await action.count() === 1 && await action.isVisible()) return await action.isEnabled();
    } catch {
      // Keep caller selectors and DOM values out of the diagnostic.
    }
    throw new Error(`${prefix} use one visible confirmation action`);
  }

  let ready;
  try {
    ready = await field.count() === 1 && await field.isEditable() &&
      await field.evaluate((el, {boundary, limit}) => el instanceof HTMLInputElement && el.type === 'date' && el.willValidate &&
        el.getAttribute(boundary) === limit, {boundary, limit});
  } catch {
    throw new Error(`${prefix} could not inspect the settled native date field`);
  }
  assert.ok(ready, `${prefix} use one editable native date field with the expected limit`);

  const before = await inspect(outside);
  assert.ok(before.native && before.expectedLimit && before.valueRetained && before.outside && !before.inRange,
    `${prefix} outside date did not retain the entered value and expected native range violation`);
  if (message !== undefined) {
    assert.ok(before.hasInvalidState, `${prefix} mark the out-of-range field aria-invalid`);
    assert.ok(before.messageId, `${prefix} associate the field with one unique expected correction message`);
    assert.ok(before.shown, `${prefix} the associated correction is hidden, clipped, offscreen or obstructed`);
  }
  if (action) assert.equal(await actionEnabled(), false, `${prefix} disable confirmation while the date is outside the bound`);

  const after = await inspect(limit, before.messageId);
  assert.ok(after.native && after.expectedLimit && after.valueRetained && after.inRange,
    `${prefix} retain the exact inclusive boundary as a valid date after correction`);
  if (message !== undefined) {
    assert.ok(!after.hasInvalidState && !after.associated && !after.stale,
      `${prefix} clear the invalid state and correction message after recovery`);
  }
  if (action) assert.equal(await actionEnabled(), true, `${prefix} re-enable confirmation with the corrected date and valid sibling fields`);
}

export function assertConfirmationReach(options) {
  return checkConfirmationReach(options, assertInitialReach, (labels, {readText = false} = {}) =>
    measureTextLayout(labels, {maxLines: Number.MAX_SAFE_INTEGER, insideViewport: true, readText}));
}

export async function assertTextLayout(labels, {maxLines, keepWords = false} = {}) {
  return measureTextLayout(labels, {maxLines, keepWords});
}

// Select comparable, settled text labels, not entire panels or input values.
// Measure horizontal line bands across inline formatting and bidirectional runs.
// Scrolling a menu can expose its next row. Clipping inside that row cannot.
async function measureTextLayout(labels, {maxLines, keepWords = false, insideViewport = false, readText = false}) {
  if (!Number.isSafeInteger(maxLines) || maxLines < 1 || typeof keepWords !== 'boolean') {
    throw new Error('Text layout: provide a positive integer maxLines and optional boolean keepWords');
  }
  let result;
  try {
    result = await labels.evaluateAll(async (targets, {maxLines, keepWords, insideViewport, readText}) => {
      await document.fonts.ready;
      const view = insideViewport ? window.visualViewport : null;
      if (insideViewport && (!view || window !== window.top)) {
        return {issue: 'measure text in the main document visual viewport'};
      }
      const viewport = view && {left: view.offsetLeft, top: view.offsetTop,
        right: view.offsetLeft + view.width, bottom: view.offsetTop + view.height};
      const range = document.createRange();
      const boxes = new Map();
      function box(element) {
        if (!boxes.has(element)) {
          const {overflowX, overflowY, display} = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          const left = rect.left + element.clientLeft;
          const top = rect.top + element.clientTop;
          boxes.set(element, display === 'inline' || display === 'contents' ? {} : {
            overflowX, overflowY, left, top,
            scrollsX: (overflowX === 'auto' || overflowX === 'scroll') && element.scrollWidth > element.clientWidth,
            scrollsY: (overflowY === 'auto' || overflowY === 'scroll') && element.scrollHeight > element.clientHeight,
            right: left + element.clientWidth, bottom: top + element.clientHeight,
          });
        }
        return boxes.get(element);
      }
      function outside(rect, bounds, axis, tolerance) {
        const [start, end] = axis === 'x' ? ['left', 'right'] : ['top', 'bottom'];
        return rect[start] < bounds[start] - tolerance || rect[end] > bounds[end] + tolerance;
      }
      function clipped(parent, rect) {
        let x = true;
        let y = true;
        for (let el = parent; el && (x || y); el = el.assignedSlot ?? el.parentElement ?? el.getRootNode().host) {
          const bounds = box(el);
          const {overflowX, overflowY, scrollsX, scrollsY} = bounds;
          const clips = overflow => overflow === 'hidden' || overflow === 'clip' ||
            (insideViewport && (overflow === 'auto' || overflow === 'scroll'));
          if (x && clips(overflowX) && outside(rect, bounds, 'x', 1)) return true;
          if (y && clips(overflowY) && outside(rect, bounds, 'y', 1)) return true;
          if (!insideViewport && scrollsX) x = false;
          if (!insideViewport && scrollsY) y = false;
        }
        return false;
      }
      function lineCount(rects) {
        let lines = 0;
        let middle = -Infinity;
        for (const rect of rects.sort((a, b) => a.top - b.top)) {
          if (rect.top > middle) {
            middle = rect.top + rect.height / 2;
            lines++;
          }
        }
        return lines;
      }
      const fragments = () => [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
      const counts = [];
      const texts = [];
      for (const [index, target] of targets.entries()) {
        const issue = reason => ({issue: `target ${index + 1} ${reason}`});
        const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
        const rects = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.data.trim()) continue;
          let parent = node.parentElement;
          while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement;
          const visible = parent?.checkVisibility({opacityProperty: true, visibilityProperty: true});
          if (!visible && !readText) continue;
          range.selectNodeContents(node);
          const runs = fragments();
          if (!visible) {
            // innerText can include transparent or content-visibility:hidden text.
            if (runs.length && getComputedStyle(parent).visibility === 'visible') {
              return issue('contains hidden text');
            }
            continue;
          }
          if (readText && runs.length) {
            for (let el = parent; el; el = el.assignedSlot ?? el.parentElement ?? el.getRootNode().host) {
              const style = getComputedStyle(el);
              if (style.clipPath !== 'none' || style.clip !== 'auto') return issue('has clipped text');
            }
          }
          if (viewport && runs.some(rect => outside(rect, viewport, 'x', 1) || outside(rect, viewport, 'y', 1))) {
            return issue('extends beyond the visual viewport');
          }
          if (runs.some(rect => clipped(parent, rect))) return issue('has clipped text');
          rects.push(...runs);
          if (!keepWords || lineCount(runs) < 2) continue;
          // Only inspect words in text nodes spanning multiple lines. Callers
          // omit this constraint where a script or long token may wrap freely.
          for (const word of node.data.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
            range.setStart(node, word.index);
            range.setEnd(node, word.index + word[0].length);
            if (lineCount(fragments()) > 1) return issue('breaks inside a word');
          }
        }
        const lines = lineCount(rects);
        if (!lines) return issue('has no rendered text');
        if (lines > maxLines) return issue(`occupies ${lines} lines (limit ${maxLines})`);
        counts.push(lines);
        if (readText) texts.push(target.innerText);
      }
      return {counts, texts};
    }, {maxLines, keepWords, insideViewport, readText});
  } catch {
    throw new Error('Text layout: could not measure settled labels');
  }
  if (result.issue) throw new Error(`Text layout: ${result.issue}`);
  if (!result.counts.length) throw new Error('Text layout: select at least one rendered label');
  return readText ? result.texts : result.counts;
}

export function assertResponsiveDraft(page, options) {
  return checkResponsiveDraft(page, options, {assertDraftTransition, assertInitialReach});
}

/** Exercise the real download after checking the caller's settled export state. */
export async function assertExportScope({
  page, action, cue, scope, readIdentifiers, matching, hiddenInScope, outOfScope,
  activate = (control, timeout) => control.click({timeout}), timeout = 10_000, exhaustive = true,
}) {
  const prefix = 'Export scope:';
  if (!['broader', 'filtered'].includes(scope) || !Number.isFinite(timeout) || timeout <= 0 ||
      typeof readIdentifiers !== 'function' || typeof activate !== 'function' || typeof exhaustive !== 'boolean' ||
      (scope === 'filtered' && !exhaustive)) {
    throw new Error(`${prefix} specify a scope, a download parser and a positive timeout. Filtered exports require complete fixtures`);
  }
  const groups = [matching, hiddenInScope, outOfScope];
  const identifiers = value => Array.isArray(value) &&
    value.every(id => typeof id === 'string' && id.trim().length > 0);
  if (!groups.every(group => identifiers(group) && group.length > 0) ||
      new Set(groups.flat()).size !== groups.flat().length) {
    throw new Error(`${prefix} provide distinct matching, filtered-out in-scope and out-of-scope identifiers`);
  }
  if (!action || action.page() !== page) throw new Error(`${prefix} locate the final download action on this page`);
  if (scope === 'broader' || cue) {
    let visible = false;
    try {
      if (cue?.page() === page && await cue.count() === 1) {
        await assertTextLayout(cue, {maxLines: Number.MAX_SAFE_INTEGER});
        visible = await cue.evaluate(el => {
          if (!el.checkVisibility({opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true})) {
            return false;
          }
          return new Promise(resolve => {
            const trackVisibility = 'isVisible' in IntersectionObserverEntry.prototype;
            const observer = new IntersectionObserver(([entry]) => {
              clearTimeout(timer);
              observer.disconnect();
              resolve(entry.isIntersecting && entry.intersectionRatio >= 0.999 &&
                entry.boundingClientRect.width > 0 && entry.boundingClientRect.height > 0 &&
                (!trackVisibility || entry.isVisible));
            }, {threshold: [1], trackVisibility, delay: 100});
            const timer = setTimeout(() => {
              observer.disconnect();
              resolve(false);
            }, 1000);
            observer.observe(el);
          });
        }, undefined, {timeout: 1000});
      }
    } catch {
      // Keep locator, parsed data and page content out of failure reports.
    }
    assert.ok(visible, `${prefix} show one readable scope cue in the viewport before downloading`);
  }

  let download;
  try {
    [download] = await Promise.all([
      page.waitForEvent('download', {timeout}),
      activate(action, timeout),
    ]);
    if (await download.failure()) throw new Error();
  } catch {
    throw new Error(`${prefix} the action must produce a successful download`);
  }
  let actual;
  try {
    actual = await readIdentifiers(download);
  } catch {
    throw new Error(`${prefix} could not parse identifiers from the download`);
  }
  assert.ok(identifiers(actual), `${prefix} the parser must return an array of record identifier strings`);
  const found = new Set(actual);
  assert.ok(matching.every(id => found.has(id)), `${prefix} the download omits a matching record`);
  assert.ok(outOfScope.every(id => !found.has(id)), `${prefix} the download contains an out-of-scope record`);
  if (scope === 'broader') {
    assert.ok(hiddenInScope.every(id => found.has(id)), `${prefix} the download omits a filtered-out in-scope record`);
  }
  if (exhaustive) {
    const expectedSize = matching.length + (scope === 'broader' ? hiddenInScope.length : 0);
    assert.ok(found.size === expectedSize, `${prefix} the ${scope} download contains an extra record`);
  }
}

export {assertRecordChoice} from './choice.mjs';

export {assertSavedDefaults} from './defaults.mjs';

export {checkDisclosureMotion} from './motion.mjs';
