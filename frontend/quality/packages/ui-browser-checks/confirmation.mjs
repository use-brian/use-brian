const prefix = 'Confirmation reach:';
const tidy = value => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';

// Measure an explicit, settled reading checkpoint without moving focus or scroll.
export async function checkConfirmationReach({
  dialog, consequences = [], actions = [], focus, minimum = 44, identity,
} = {}, assertInitialReach, assertVisibleText) {
  if (!dialog || !Array.isArray(consequences) || !Array.isArray(actions) ||
      !(consequences.length || actions.length || focus || identity) || !Number.isFinite(minimum) || minimum < 0) {
    throw new Error(`${prefix} provide a dialog, at least one text or control locator, and a nonnegative minimum`);
  }

  const expected = tidy(identity?.expected);
  const alternative = tidy(identity?.alternative);
  if (identity !== undefined && (!identity?.cue || !expected || !alternative || expected === alternative)) {
    throw new Error(`${prefix} provide an identity cue and two distinct expected cue texts`);
  }

  let visibleDialog;
  try {
    visibleDialog = await dialog.evaluateAll(([element, ...others]) =>
      !others.length && element?.matches('dialog[open], [role="dialog"], [role="alertdialog"]') &&
      element.checkVisibility({opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true}));
  } catch {
    // Locator errors can contain private record names and selectors.
  }
  if (!visibleDialog) throw new Error(`${prefix} use one open, visible dialog`);

  async function inside(locator, label) {
    let scoped;
    try {
      scoped = locator.page() === dialog.page() && await locator.count() === 1 &&
        await locator.and(dialog.locator('*')).count() === 1;
    } catch {
      // Omit browser and locator details.
    }
    if (!scoped) throw new Error(`${prefix} locate one ${label} inside the dialog`);
  }

  async function activeFocus() {
    let active;
    try {
      active = await focus.evaluateAll(([element, ...others]) => !others.length && element?.matches(':focus'));
    } catch {
      // Omit browser and locator details.
    }
    if (!active) throw new Error(`${prefix} keyboard focus must be on the expected action`);
  }

  if (focus) {
    await inside(focus, 'focused action');
    await activeFocus();
  }
  if (identity) {
    const {cue} = identity;
    let count;
    try {
      if (cue.page() === dialog.page()) count = await cue.count();
    } catch {
      // Omit browser and locator details.
    }
    if (count === 0) throw new Error(`${prefix} identity cue is missing`);
    await inside(cue, 'identity cue');
    let text;
    try {
      [text] = await assertVisibleText(cue, {readText: true});
    } catch (error) {
      const reason = error.message.replace(/^Text layout: target 1 /, '');
      throw new Error(`${prefix} identity cue: ${reason}`);
    }
    const actual = tidy(text);
    if (actual === alternative) throw new Error(`${prefix} identity cue identifies the alternative record`);
    if (actual !== expected) throw new Error(`${prefix} expected identity cue is missing`);
  }
  for (const [index, consequence] of consequences.entries()) {
    const label = `consequence ${index + 1}`;
    await inside(consequence, label);
    try {
      await assertVisibleText(consequence);
    } catch (error) {
      throw new Error(`${prefix} ${label}: ${error.message.replace(/^Text layout: target 1 /, '')}`);
    }
  }
  for (const [index, action] of actions.entries()) {
    const label = `action ${index + 1}`;
    await inside(action, label);
    try {
      await assertInitialReach(action, {minimum});
    } catch (error) {
      throw new Error(`${prefix} ${label}: ${error.message.replace(/^Initial reach: /, '')}`);
    }
  }
  if (focus) {
    if (!actions.includes(focus)) {
      try {
        await assertInitialReach(focus, {minimum});
      } catch (error) {
        throw new Error(`${prefix} focused action: ${error.message.replace(/^Initial reach: /, '')}`);
      }
    }
    await activeFocus();
  }
}
