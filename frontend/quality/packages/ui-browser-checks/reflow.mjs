const validViewport = viewport => ['width', 'height'].every(dimension =>
  Number.isSafeInteger(viewport?.[dimension]) && viewport[dimension] > 0);
const sameViewport = (a, b) => a.width === b.width && a.height === b.height;

async function focusIssue(locator, measureVisibility = false) {
  try {
    return await locator.evaluateAll(async ([target, ...others], measureVisibility) => {
      const focused = () => {
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
        return target && !others.length && active === target &&
          target.checkVisibility({visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true}) &&
          !target.closest('[inert]') && !target.matches(':disabled');
      };
      if (!focused()) return 'keyboard focus is missing from the expected visible control';
      if (!measureVisibility) return undefined;

      // Intersection geometry accounts for ancestor clipping without scrolling.
      const rect = await new Promise(resolve => {
        const observer = new IntersectionObserver(([entry]) => {
          clearTimeout(timer);
          observer.disconnect();
          resolve(entry.intersectionRect);
        });
        const timer = setTimeout(() => {
          observer.disconnect();
          resolve(null);
        }, 1000);
        observer.observe(target);
      });
      if (!rect) return 'keyboard focus visibility could not be measured';
      if (!focused()) return 'keyboard focus is missing from the expected visible control';
      const view = window.visualViewport;
      const left = Math.max(rect.left, view.offsetLeft);
      const top = Math.max(rect.top, view.offsetTop);
      const right = Math.min(rect.right, view.offsetLeft + view.width);
      const bottom = Math.min(rect.bottom, view.offsetTop + view.height);
      if (right <= left || bottom <= top) return 'keyboard focus is outside the visible viewport or fully clipped';

      // Sample the visible portion only. Transparent pointer shields do not
      // hide focus, and an oversized editor need not fit inside the viewport.
      const covers = new Map();
      const color = new OffscreenCanvas(1, 1).getContext('2d', {willReadFrequently: true});
      const opaque = element => {
        if (covers.has(element)) return covers.get(element);
        const style = getComputedStyle(element);
        let result = false;
        if (color && style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundClip !== 'text') {
          color.clearRect(0, 0, 1, 1);
          color.fillStyle = style.backgroundColor;
          color.fillRect(0, 0, 1, 1);
          result = color.getImageData(0, 0, 1, 1).data[3] === 255;
          for (let parent = element; result && parent; parent = parent.parentElement ?? parent.getRootNode().host) {
            result = getComputedStyle(parent).opacity === '1';
          }
        }
        covers.set(element, result);
        return result;
      };
      const exposedAt = (x, y) => {
        for (let part = target; part; part = part.getRootNode().host) {
          const hits = part.getRootNode().elementsFromPoint(x, y);
          let boundary = hits.findIndex(element => part.contains(element));
          if (boundary === -1) {
            if (getComputedStyle(part).pointerEvents !== 'none') return false;
            boundary = hits.findIndex(element => element.contains(part));
          }
          if (hits.slice(0, boundary === -1 ? hits.length : boundary).some(opaque)) return false;
        }
        return true;
      };
      const fractions = [0.5, 0.1, 0.35, 0.65, 0.9];
      if (fractions.some(x => fractions.some(y => exposedAt(left + x * (right - left), top + y * (bottom - top))))) {
        return undefined;
      }
      return 'keyboard focus is covered across the sampled visible area';
    }, measureVisibility);
  } catch {
    return 'keyboard focus could not be measured';
  }
}

async function checkAction({action, minimum}, timeout, assertInitialReach) {
  if (await action.count() !== 1) throw new Error('the action must resolve to one control');
  if (minimum !== undefined) {
    await assertInitialReach(action, {minimum});
    return;
  }
  const visible = await action.evaluate(el =>
    el.checkVisibility({visibilityProperty: true, opacityProperty: true}) && !el.closest('[inert]'), undefined, {timeout});
  if (!visible) throw new Error('the action is hidden');
  await action.click({trial: true, timeout});
}

// A successful trial can scroll composed ancestors of the action. Capture their
// positions so the next viewport begins where the user left the editor.
function actionScrollPositions(action, timeout) {
  return action.evaluateHandle(target => {
    const positions = [];
    for (let node = target; node; node = node.assignedSlot ?? node.parentElement ??
        node.getRootNode().host ?? node.ownerDocument.defaultView.frameElement) {
      positions.push({node, left: node.scrollLeft, top: node.scrollTop});
    }
    return positions;
  }, undefined, {timeout});
}

async function restoreActionScroll(positions) {
  return positions.evaluate(entries => {
    let changed = false;
    for (const {node, left, top} of entries) {
      if (node.isConnected && (node.scrollLeft !== left || node.scrollTop !== top)) {
        node.scrollTo({left, top, behavior: 'instant'});
        changed = true;
      }
    }
    return changed;
  });
}

async function observeActionFrame(page, label) {
  const observed = await page.evaluate(() => new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 1000);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve(true);
    });
  })).catch(() => false);
  if (!observed) throw new Error(`Responsive draft: ${label} state after measuring the action could not be observed`);
}

export async function checkResponsiveDraft(
  page,
  {read, initial, steps, requiredRows, timeout = 1000},
  {assertDraftTransition, assertInitialReach},
) {
  const start = page.viewportSize();
  if (!validViewport(start) || !Array.isArray(steps) || steps.length < 2 ||
      !steps.every(step => validViewport(step?.viewport)) ||
      !steps.some(({viewport}) => viewport.width !== start.width) ||
      !sameViewport(start, steps.at(-1).viewport)) {
    throw new Error('Responsive draft: set a starting viewport, cross to a different width and return to the starting viewport');
  }
  const checkpoints = [{...initial, viewport: start}, ...steps.map(step => ({...initial, ...step}))];
  if (typeof read !== 'function' || !Number.isFinite(timeout) || timeout <= 0 ||
      checkpoints.some(({settle, focus, action, minimum}) => typeof settle !== 'function' ||
        focus?.page?.() !== page || action?.page?.() !== page ||
        (minimum !== undefined && (!Number.isFinite(minimum) || minimum < 0)))) {
    throw new Error('Responsive draft: provide a draft reader, a layout wait, a focus locator and an action locator on the same page');
  }
  let baseline;
  const documentHandle = await page.evaluateHandle(() => document);
  try {
    for (const [index, point] of checkpoints.entries()) {
      const {viewport, settle, focus} = point;
      const label = index ? `step ${index} (${viewport.width} × ${viewport.height} CSS px)` : 'initial viewport';
      try {
        if (index) await page.setViewportSize(viewport);
        await settle();
      } catch {
        throw new Error(`Responsive draft: ${label} layout did not settle`);
      }
      if (!await documentHandle.evaluate(original => original === document).catch(() => false)) {
        throw new Error(`Responsive draft: ${label} replaced the document`);
      }
      const actualViewport = page.viewportSize();
      if (!actualViewport || !sameViewport(viewport, actualViewport)) {
        throw new Error(`Responsive draft: ${label} changed the requested viewport`);
      }

      const readDraft = async () => {
        try {
          return structuredClone(await read());
        } catch {
          throw new Error(`Responsive draft: ${label} draft readback failed`);
        }
      };
      const issues = [];
      const focusFailure = await focusIssue(focus, true);
      if (focusFailure) issues.push(focusFailure);
      const snapshot = await readDraft();
      if (index === 0) baseline = snapshot;
      try {
        await assertDraftTransition({before: baseline, after: snapshot, requiredRows});
      } catch (error) {
        issues.push(error.message);
      }
      if (issues.length) throw new Error(`Responsive draft: ${label} ${issues.join('. ')}`);

      const checkAfterAction = async () => {
        if (!await documentHandle.evaluate(original => original === document).catch(() => false)) {
          throw new Error(`Responsive draft: ${label} replaced the document after measuring the action`);
        }
        const focusAfterAction = await focusIssue(focus);
        if (focusAfterAction) throw new Error(`Responsive draft: ${label} ${focusAfterAction} after measuring the action`);
        const afterAction = await readDraft();
        try {
          await assertDraftTransition({before: snapshot, after: afterAction, requiredRows});
        } catch (error) {
          throw new Error(`Responsive draft: ${label} ${error.message} after measuring the action`);
        }
      };
      let scrollPositions;
      try {
        try {
          if (point.minimum === undefined && index < checkpoints.length - 1) {
            scrollPositions = await actionScrollPositions(point.action, timeout);
          }
          await checkAction(point, timeout, assertInitialReach);
        } catch {
          // Playwright errors may include page content and selector arguments.
          throw new Error(`Responsive draft: ${label} required action must be reachable and enabled`);
        }
        // A trial can dispatch a scroll event. Read the draft after that frame.
        if (point.minimum === undefined) await observeActionFrame(page, label);
        await checkAfterAction();
        if (scrollPositions) {
          const restored = await restoreActionScroll(scrollPositions).catch(() => {
            throw new Error(`Responsive draft: ${label} action scroll could not be restored`);
          });
          if (restored) {
            await observeActionFrame(page, label);
            await checkAfterAction();
          }
        }
      } finally {
        await scrollPositions?.dispose();
      }
    }
  } finally {
    await documentHandle.dispose();
  }
}
