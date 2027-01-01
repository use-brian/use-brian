const prefix = 'Deferred focus:';
const timeout = 1000;

async function observe(action, problem) {
  try {
    return await action();
  } catch {
    // Browser and callback errors can include private selectors or page text.
    throw new Error(`${prefix} ${problem}`);
  }
}

async function focused(locator) {
  return await locator.count() === 1 && await locator.evaluate(el =>
    window === window.top && el.isConnected && el.matches(':focus') && el.getRootNode().activeElement === el,
  undefined, {timeout});
}

async function assertDestination(locator, state) {
  const inView = await observe(async () => await focused(locator) && await locator.evaluate(async el => {
    if (!el.checkVisibility({visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true})) {
      return false;
    }
    return await new Promise(resolve => {
      const finish = visible => {
        clearTimeout(timer);
        observer.disconnect();
        resolve(visible && el.isConnected && el.getRootNode().activeElement === el);
      };
      const observer = new IntersectionObserver(([entry]) => {
        const rect = entry.intersectionRect;
        const view = window.visualViewport;
        finish(rect.right > view.offsetLeft && rect.bottom > view.offsetTop &&
          rect.left < view.offsetLeft + view.width && rect.top < view.offsetTop + view.height &&
          rect.width > 0 && rect.height > 0);
      });
      const timer = setTimeout(() => finish(false), 1000);
      observer.observe(el);
    });
  }, undefined, {timeout}), `could not measure the ${state}`);
  if (!inView) {
    throw new Error(`${prefix} native focus must be on the visible ${state} destination before scrolling`);
  }
}

function watchFocus(el) {
  let blurred = el.getRootNode().activeElement !== el;
  const onBlur = () => { blurred = true; };
  el.addEventListener('blur', onBlur);
  const nodes = new Set([el.ownerDocument.scrollingElement]);
  for (let node = el; node; node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host) {
    nodes.add(node);
  }
  nodes.delete(null);
  const positions = Array.from(nodes, node => ({node, left: node.scrollLeft, top: node.scrollTop}));
  const view = el.ownerDocument.defaultView.visualViewport;
  const {offsetLeft, offsetTop} = view;
  return {
    stayedFocused: () => !blurred && el.isConnected && el.getRootNode().activeElement === el,
    keptScroll: () => view.offsetLeft === offsetLeft && view.offsetTop === offsetTop &&
      positions.every(({node, left, top}) => node.isConnected && node.scrollLeft === left && node.scrollTop === top),
    stop: () => el.removeEventListener('blur', onBlur),
  };
}

export async function checkDeferredFocus({
  trigger, pending, release, settled, focus, key = 'Enter', pendingFocus = trigger, move, minimum,
}, assertInitialReach) {
  const page = trigger?.page?.();
  const locators = [focus, pendingFocus];
  if (move) locators.push(move.focus);
  if (!page || locators.some(locator => locator?.page?.() !== page) ||
      !['Enter', 'Space'].includes(key) || [pending, release, settled].some(action => typeof action !== 'function') ||
      minimum !== undefined && (!Number.isFinite(minimum) || minimum < 0) ||
      move && (!Array.isArray(move.keys) || !move.keys.length ||
        move.keys.some(key => !['Tab', 'Shift+Tab'].includes(key)))) {
    throw new Error(`${prefix} supply destinations on the trigger page, held-response callbacks and valid keyboard and reach options`);
  }
  const ready = await observe(async () => await focused(trigger) && await trigger.isEnabled({timeout}),
    'could not measure starting focus');
  if (!ready) throw new Error(`${prefix} start with keyboard focus on the enabled trigger`);

  await observe(() => page.keyboard.press(key), 'keyboard activation failed');
  let guard;
  try {
    let pendingError;
    try {
      await observe(pending, 'the operation did not enter the held pending state');
      await assertDestination(pendingFocus, 'pending destination');
      if (move) {
        for (const tab of move.keys) await observe(() => page.keyboard.press(tab), 'pending keyboard move failed');
        if (await focused(pendingFocus)) {
          throw new Error(`${prefix} the pending Tab sequence did not leave the pending destination`);
        }
        await assertDestination(move.focus, 'destination reached while pending');
      }
      const retained = move?.focus ?? focus;
      if (move || await focused(retained)) {
        guard = await observe(() => retained.evaluateHandle(watchFocus, undefined, {timeout}),
          'could not observe focus retention');
      }
    } catch (error) {
      pendingError = error;
    }

    const completion = async () => {
      await observe(release, 'the controlled response could not be released');
      await observe(settled, 'the operation did not reach the expected settled state');
    };
    if (pendingError) {
      await completion().catch(() => {});
      throw pendingError;
    }
    await completion();

    const expected = move?.focus ?? focus;
    await assertDestination(expected, 'settled destination');
    if (minimum !== undefined) await assertInitialReach(expected, {minimum});
    if (guard) {
      const retained = await observe(() => guard.evaluate(watcher => ({
        focus: watcher.stayedFocused(),
        scroll: watcher.keptScroll(),
      })), 'could not verify focus and scroll retention');
      if (!retained.focus) throw new Error(`${prefix} the response interrupted focus on the retained destination`);
      if (move && !retained.scroll) throw new Error(`${prefix} the response changed scroll after the pending Tab move`);
    }
  } finally {
    if (guard) {
      await guard.evaluate(watcher => watcher.stop()).catch(() => {});
      await guard.dispose().catch(() => {});
    }
  }
}
