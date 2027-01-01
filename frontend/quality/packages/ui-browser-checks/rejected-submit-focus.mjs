async function focused(control) {
  return await control.count() === 1 &&
    await control.evaluate(el => el.isConnected && el.getRootNode().activeElement === el, undefined, {timeout: 1000});
}

async function perform(action, description, prefix) {
  try {
    await action();
  } catch {
    throw new Error(`${prefix} ${description}`);
  }
}

// The callbacks only control and observe the held response. Keyboard input and
// focus checks are separate so a locator action cannot repair the result.
export function assertRejectedSubmitFocus({submit, pending, reject, settled, key, correction, move}) {
  return checkHeldSubmitFocus({submit, pending, release: reject, settled, key, correction, move}, {
    prefix: 'Rejected submit focus:',
    releaseName: 'reject',
    outcome: 'rejected',
    focusOutcome: 'rejection',
    target: correction ? 'the expected correction control' : 'the submitting control',
  });
}

export async function checkHeldSubmitFocus(
  {submit, pending, release, settled, key = 'Enter', correction, move},
  {prefix, releaseName, outcome, focusOutcome, target, preserveMovedScroll = false},
) {
  if (!['Enter', 'Space'].includes(key) || [pending, release, settled].some(action => typeof action !== 'function')) {
    throw new Error(`${prefix} supply a keyboard activation key and callbacks to hold, ${releaseName} and settle the submission`);
  }
  const page = submit.page();
  if ((correction && correction.page() !== page) || (move &&
      (move.focus?.page?.() !== page || !Array.isArray(move.keys) || !move.keys.length ||
      move.keys.some(key => !['Tab', 'Shift+Tab'].includes(key))))) {
    throw new Error(`${prefix} supply controls on the submitting page and a nonempty Tab sequence for a pending move`);
  }
  if (!await focused(submit) || !await submit.isEnabled({timeout: 1000})) {
    throw new Error(`${prefix} start with keyboard focus on the enabled submitting control`);
  }

  let guard;
  try {
    try {
      await perform(() => page.keyboard.press(key), 'keyboard activation failed', prefix);
      await perform(pending, 'the submission did not enter the held pending state', prefix);
      if (move) {
        for (const key of move.keys) await page.keyboard.press(key);
        if (await focused(submit) || !await focused(move.focus)) {
          throw new Error(`${prefix} the pending Tab sequence did not reach the specified new control`);
        }
        guard = await move.focus.evaluateHandle((el, preserveMovedScroll) => {
          let lost = false;
          const blur = () => { lost = true; };
          el.addEventListener('blur', blur);
          const positions = [];
          if (preserveMovedScroll) {
            for (let node = el; node; node = node.assignedSlot ?? node.parentElement ??
                node.getRootNode().host ?? node.ownerDocument.defaultView.frameElement) {
              positions.push({node, left: node.scrollLeft, top: node.scrollTop});
            }
          }
          return {
            scrollRetained: () => positions.every(({node, left, top}) =>
              node.isConnected && node.scrollLeft === left && node.scrollTop === top),
            retained: () => !lost && el.isConnected && el.getRootNode().activeElement === el,
            disconnect: () => el.removeEventListener('blur', blur),
          };
        }, preserveMovedScroll, {timeout: 1000});
      }
    } finally {
      await perform(release, `the controlled response for the ${outcome} submission could not be released`, prefix);
      await perform(settled, `the ${outcome} submission did not settle`, prefix);
    }
    if (move) {
      if (!await guard.evaluate(({retained}) => retained()) || !await focused(move.focus)) {
        throw new Error(`${prefix} the response interrupted keyboard focus on the control reached while pending`);
      }
      if (preserveMovedScroll && !await guard.evaluate(({scrollRetained}) => scrollRetained())) {
        throw new Error(`${prefix} the response changed scroll at the control reached while pending`);
      }
    } else {
      const expected = correction ?? submit;
      if (!await focused(expected) || !await expected.isEnabled({timeout: 1000})) {
        throw new Error(`${prefix} keyboard focus after ${focusOutcome} must be on ${target} and that control must be enabled`);
      }
    }
  } finally {
    if (guard) {
      await guard.evaluate(({disconnect}) => disconnect()).catch(() => {});
      await guard.dispose();
    }
  }
}
