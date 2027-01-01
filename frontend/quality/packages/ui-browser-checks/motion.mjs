import assert from 'node:assert/strict';

const tolerance = 0.5;
const sameHeight = (a, b) => Math.abs(a - b) <= tolerance;
const between = (height, a, b) => height > Math.min(a, b) + tolerance && height < Math.max(a, b) - tolerance;

// Exercise a mounted, in-flow disclosure. A visual indicator should be the
// element with the animated transform, or null for an explicitly static label.
export async function checkDisclosureMotion(trigger, panel, options) {
  assert.ok(options && (options.indicator === null || typeof options.indicator?.elementHandle === 'function'),
    'Disclosure motion: provide an indicator locator or null for a static label');
  const handles = [];
  const pin = async locator => {
    const handle = await locator.elementHandle({timeout: 2000});
    handles.push(handle);
    return handle;
  };
  const page = trigger.page();
  let observer;
  try {
    await trigger.focus({timeout: 2000});
    const target = await pin(trigger);
    const body = await pin(panel);
    const content = options.content ? await pin(options.content) : body;
    const indicator = options.indicator ? await pin(options.indicator) : null;
    observer = await body.evaluateHandle((body, {target, content, indicator}) => {
      if (!body.contains(content) || (indicator && !target.contains(indicator))) {
        throw new Error('Disclosure motion: use a content element inside the panel and an indicator inside the trigger');
      }
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const geometry = ['height', 'maxHeight', 'minHeight', 'blockSize', 'maxBlockSize', 'gridTemplateRows', 'clipPath',
        'transform', 'translate', 'scale', 'opacity'];
      const indication = ['transform', 'rotate', 'translate', 'scale', 'opacity'];
      const tracked = new Map();
      const keys = new WeakMap();
      const stepped = new Set();
      const isStep = easing => /^(?:steps\(|step-start$|step-end$)/.test(easing);
      const track = (el, properties) => {
        for (const animation of el.getAnimations()) {
          if (!keys.has(animation)) {
            const keyframes = animation.effect.getKeyframes();
            const moves = keyframes.some(frame => properties.some(property => property in frame));
            keys.set(animation, {
              moves,
              steps: moves && (isStep(animation.effect.getTiming().easing) || keyframes.some(frame => isStep(frame.easing))),
            });
          }
          const {moves, steps} = keys.get(animation);
          if (!moves) continue;
          tracked.set(animation, animation.effect.getComputedTiming().endTime);
          if (steps) stepped.add(animation);
        }
      };
      // aria-hidden and inert can take effect before the end of the visual
      // close. They do not hide painted pixels.
      const parent = node => node.parentElement ?? node.getRootNode().host;
      const painted = el => {
        if (!el.isConnected || getComputedStyle(el).visibility !== 'visible') return false;
        for (let node = el; node; node = parent(node)) {
          const style = getComputedStyle(node);
          if (Number(style.opacity) === 0 || style.display === 'none' || style.contentVisibility === 'hidden') return false;
        }
        return el.getClientRects().length > 0;
      };
      const indicatorHasArea = element => {
        const area = node => [...node.getClientRects()].some(rect => rect.width > 0 && rect.height > 0) ||
          (node instanceof SVGGeometryElement && getComputedStyle(node).stroke !== 'none' &&
            [...node.getClientRects()].some(rect => rect.width > 0 || rect.height > 0));
        return area(element) || [...element.querySelectorAll('*')].some(node => painted(node) && area(node)) ||
          ['::before', '::after'].some(part => {
            const style = getComputedStyle(element, part);
            return style.visibility === 'visible' && Number(style.opacity) > 0 &&
              !['none', 'normal'].includes(style.content) &&
              (style.content !== '""' || parseFloat(style.width) > 0 || parseFloat(style.height) > 0 ||
                ['Top', 'Right', 'Bottom', 'Left'].some(edge => parseFloat(style['border' + edge + 'Width']) > 0));
          });
      };
      const excluded = (element, fromAccessibilityTree = false) => {
        for (let node = element; node; node = parent(node)) {
          if (node.inert || (fromAccessibilityTree && node.getAttribute('aria-hidden') === 'true')) return true;
        }
        return false;
      };

      // Inspect text and interactive/media boxes at rest. The outer page can
      // scroll. With the panel open, allow overflow a local scrollport can expose.
      const controlSelector = 'a[href],area[href],button,input,select,textarea,summary,iframe,[tabindex],[contenteditable],audio[controls],video[controls]';
      const boxSelector = controlSelector + ',img,canvas,svg,object,embed';
      const inset = (box, clipPath) => {
        const match = /^inset\(([^)]+)\)$/.exec(clipPath);
        if (!match) return;
        const lengths = match[1].split(/\s+round\s+/)[0].trim().split(/\s+/);
        if (lengths.length > 4 || lengths.some(value => !/^-?(?:\d*\.)?\d+(?:px|%)$/.test(value) && value !== '0')) return;
        const [top, right = top, bottom = top, left = right] = lengths;
        const size = (value, extent) => parseFloat(value) * (value.endsWith('%') ? extent / 100 : 1);
        return {
          top: box.top + size(top, box.height), right: box.right - size(right, box.width),
          bottom: box.bottom - size(bottom, box.height), left: box.left + size(left, box.width),
        };
      };
      const resting = open => {
        const controls = [...body.querySelectorAll(controlSelector)];
        const visible = new Map();
        const isPainted = element => {
          if (!visible.has(element)) {
            // A nested disclosure owns its own resting and focus checks.
            const nested = open && element.closest('[inert]');
            visible.set(element, painted(element) && !(nested && nested !== content && content.contains(nested)));
          }
          return visible.get(element);
        };
        const clipping = new Map();
        const clip = element => {
          if (clipping.has(element)) return clipping.get(element);
          let bounds = {left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity};
          const intersect = (local, x = true, y = true) => {
            bounds = {
              left: x ? Math.max(bounds.left, local.left) : bounds.left,
              right: x ? Math.min(bounds.right, local.right) : bounds.right,
              top: y ? Math.max(bounds.top, local.top) : bounds.top,
              bottom: y ? Math.min(bounds.bottom, local.bottom) : bounds.bottom,
            };
          };
          const ancestors = [];
          for (let node = element; node; node = parent(node)) {
            if (node.nodeType === Node.ELEMENT_NODE) ancestors.unshift(node);
          }
          for (const node of ancestors) {
            const style = getComputedStyle(node);
            const box = node.getBoundingClientRect();
            const path = inset(box, style.clipPath);
            if (path) intersect(path);
            // Text fragments include their containing element's overflow clip.
            // Element fragments measure the element's own box.
            if (node === element || node === document.body || node === document.documentElement ||
              ['inline', 'contents'].includes(style.display)) continue;
            const inlineScale = node.offsetWidth ? box.width / node.offsetWidth : 1;
            const blockScale = node.offsetHeight ? box.height / node.offsetHeight : 1;
            const left = box.left + node.clientLeft * inlineScale;
            const top = box.top + node.clientTop * blockScale;
            intersect({left, right: left + node.clientWidth * inlineScale, top, bottom: top + node.clientHeight * blockScale},
              style.overflowX !== 'visible', style.overflowY !== 'visible');
            // Project the reachable part of this scrollport onto its content.
            // A parent clip can leave less of the scrollport available.
            if (open && bounds.left < bounds.right && ['scroll', 'auto'].includes(style.overflowX)) {
              const scrollable = node.scrollWidth - node.clientWidth;
              const minScroll = style.direction === 'rtl' ? -scrollable : 0;
              bounds.left -= (node.scrollLeft - minScroll) * inlineScale;
              bounds.right += (scrollable + minScroll - node.scrollLeft) * inlineScale;
            }
            if (open && bounds.top < bounds.bottom && ['scroll', 'auto'].includes(style.overflowY)) {
              bounds.top -= node.scrollTop * blockScale;
              bounds.bottom += (node.scrollHeight - node.clientHeight - node.scrollTop) * blockScale;
            }
          }
          clipping.set(element, bounds);
          return bounds;
        };
        let count = 0;
        let exposed = 0;
        let clipped = 0;
        const inspect = (element, rectangles) => {
          // Text lives inside the element's own overflow box.
          const bounds = clip(element);
          for (const rect of rectangles) {
            if (rect.width <= 0.5 || rect.height <= 0.5) continue;
            count++;
            if (Math.min(rect.right, bounds.right) - Math.max(rect.left, bounds.left) > 1 &&
                Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top) > 1) exposed++;
            if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 ||
                rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) clipped++;
          }
        };
        const checkBox = element => {
          const rectangles = [...element.getClientRects()];
          if (!element.matches('button, a[href]')) return rectangles;
          const style = getComputedStyle(element);
          const transparent = style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none' &&
            ['blockStart', 'inlineEnd', 'blockEnd', 'inlineStart'].every(side =>
              parseFloat(style['border' + side[0].toUpperCase() + side.slice(1) + 'Width']) === 0);
          if (!transparent) return rectangles;
          // Inline actions can use a negative margin to align their label.
          // Empty padding is a separate hit-area check.
          return rectangles.map(rect => {
            const scaleX = element.offsetWidth ? rect.width / element.offsetWidth : 1;
            const scaleY = element.offsetHeight ? rect.height / element.offsetHeight : 1;
            const left = rect.left + parseFloat(style.paddingLeft) * scaleX;
            const right = rect.right - parseFloat(style.paddingRight) * scaleX;
            const top = rect.top + parseFloat(style.paddingTop) * scaleY;
            const bottom = rect.bottom - parseFloat(style.paddingBottom) * scaleY;
            return {left, right, top, bottom, width: right - left, height: bottom - top};
          });
        };
        const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          if (!text.textContent.trim() || !isPainted(text.parentElement)) continue;
          range.selectNodeContents(text);
          inspect(text, range.getClientRects());
        }
        for (const element of [content, ...content.querySelectorAll(boxSelector)]) {
          if ((element !== content || element.matches(boxSelector)) && isPainted(element)) {
            inspect(element, checkBox(element));
          }
        }
        if (!count && (open || content !== body) && isPainted(content)) inspect(content, content.getClientRects());
        const focusable = controls.filter(element => !element.matches(':disabled') &&
          (element.tabIndex >= 0 || (element.isContentEditable && !element.hasAttribute('tabindex'))) &&
          element.checkVisibility({visibilityProperty: true}));
        return {
          exposed,
          clipped,
          inaccessible: excluded(content, true),
          tabbable: focusable.some(element => !excluded(element)),
        };
      };
      const read = () => {
        track(body, geometry);
        if (content !== body) track(content, geometry);
        if (indicator) track(indicator, indication);
        const style = indicator && getComputedStyle(indicator);
        return {
          time: performance.now(),
          open: target.getAttribute('aria-expanded'),
          focused: target.matches(':focus'),
          height: body.getBoundingClientRect().height,
          shown: painted(content),
          mark: style && (painted(indicator) && indicatorHasArea(indicator) ?
            [style.transform, style.rotate, style.translate, style.scale, style.opacity].join(' ') : 'hidden'),
          running: [...tracked.keys()].some(animation => animation.pending || animation.playState === 'running'),
        };
      };

      let frames = [];
      let clicks = [];
      let afterClicks = [];
      let frame;
      const tick = () => {
        frames.push(read());
        frame = requestAnimationFrame(tick);
      };
      // The capture handler records the frame at native activation, including
      // focus and geometry before the application handles that activation.
      const activate = event => {
        if (event.composedPath().includes(target)) clicks.push(read());
      };
      const afterActivation = event => {
        if (event.composedPath().includes(target)) afterClicks.push(read());
      };
      window.addEventListener('click', activate, true);
      window.addEventListener('click', afterActivation);
      frame = requestAnimationFrame(tick);
      return {
        read,
        reduced,
        resting,
        reset() {
          tracked.clear();
          stepped.clear();
          frames = [];
          clicks = [];
          afterClicks = [];
        },
        snapshot() {
          const last = frames.at(-1);
          return {last, frames, clicks, afterClicks, stepped: stepped.size > 0, duration: Math.max(0, ...tracked.values())};
        },
        stop() {
          cancelAnimationFrame(frame);
          window.removeEventListener('click', activate, true);
          window.removeEventListener('click', afterActivation);
        },
      };
    }, {target, content, indicator});

    const snapshot = () => observer.evaluate(record => record.snapshot());
    const initial = await observer.evaluate(record => ({initial: record.read(), reduced: record.reduced}));
    const {reduced} = initial;
    assert.equal(initial.initial.open, 'false', 'Disclosure motion: start with the mounted panel collapsed');
    const keyboard = () => page.keyboard.press('Enter');
    const waitFor = async (predicate, label) => {
      const deadline = Date.now() + 2600;
      while (Date.now() < deadline) {
        const trace = await snapshot();
        if (predicate(trace)) return trace;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Disclosure motion: ' + label);
    };
    const settle = (open, hold = 0) => waitFor(({last, frames, clicks}) => {
      if (!last || !clicks.length || last.open !== String(open) || last.running) return false;
      const recent = frames.filter(sample => sample.time > clicks.at(-1).time).slice(-3);
      return recent.length === 3 && last.time - clicks.at(-1).time >= hold &&
        recent.every(sample => sameHeight(sample.height, last.height) && sample.mark === last.mark && sample.shown === last.shown);
    }, 'panel or indicator did not settle after ' + (open ? 'opening' : 'closing'));
    const verifyFocus = (trace, action) => {
      assert.ok(trace.last.focused && trace.clicks.every(click => click.focused),
        'Disclosure motion: keyboard focus left the trigger while ' + action);
    };
    const verifyResting = async open => {
      const {exposed, clipped, inaccessible, tabbable} = await observer.evaluate((record, open) => record.resting(open), open);
      if (open) {
        assert.ok(exposed && !clipped, 'Disclosure motion: expanded content is missing or clipped');
        assert.ok(!inaccessible, 'Disclosure motion: expanded content is inert or hidden from accessibility');
      } else {
        assert.equal(exposed, 0, 'Disclosure motion: collapsed content remains visibly exposed');
        assert.ok(!tabbable, 'Disclosure motion: collapsed content remains in the tab order');
      }
    };
    const verifyPhase = async (open, before) => {
      const action = open ? 'opening' : 'closing';
      await observer.evaluate(record => record.reset());
      await keyboard();
      const trace = await settle(open);
      const {last, frames, duration} = trace;
      verifyFocus(trace, action);
      assert.ok(open ? last.height > before.height + tolerance && last.shown : sameHeight(last.height, initial.initial.height),
        'Disclosure motion: unexpected settled panel height or visibility when ' + action);
      if (indicator) {
        assert.ok(last.mark !== 'hidden' && last.mark !== before.mark,
          'Disclosure motion: the indicator did not change with the panel when ' + action);
      }
      if (reduced) {
        const click = trace.clicks[0];
        const lastIntermediate = frames.findLast(frame => frame.time >= click.time && frame.open === last.open &&
          (!sameHeight(frame.height, last.height) || frame.mark !== last.mark || frame.shown !== last.shown));
        assert.ok(duration <= 50 && (!lastIntermediate || lastIntermediate.time - click.time <= 50),
          'Disclosure motion: ' + action + ' exceeded 50ms under reduced motion');
      } else {
        assert.ok(!trace.stepped, 'Disclosure motion: ' + action + ' uses stepped motion');
        assert.ok(duration <= 2000, 'Disclosure motion: ' + action + ' exceeded 2000ms');
        const moving = frames.filter(frame => frame.open === last.open && frame.shown && between(frame.height, before.height, last.height));
        const visibleHeights = new Set(moving.map(frame => Math.round(frame.height * 4)));
        assert.ok(visibleHeights.size >= 2, 'Disclosure motion: ' + action + ' needs at least two visible intermediate panel heights');
        if (indicator) {
          assert.ok(moving.some(frame => frame.mark !== 'hidden' && frame.mark !== before.mark && frame.mark !== last.mark),
            'Disclosure motion: the indicator and visible panel did not move together when ' + action);
        }
      }
      await verifyResting(open);
      return trace;
    };

    await verifyResting(false);
    if (indicator) {
      assert.notEqual(initial.initial.mark, 'hidden', 'Disclosure motion: the collapsed indicator has no visible area');
    }
    const opened = await verifyPhase(true, initial.initial);
    const closed = await verifyPhase(false, opened.last);
    if (reduced) return;

    // Hold through the original motion after reversing so an interrupted
    // completion callback can neither restore stale geometry nor steal focus.
    const hold = Math.max(180, opened.duration + 80, closed.duration + 80);
    const reverse = async (open, resting) => {
      await observer.evaluate(record => record.reset());
      await keyboard();
      await waitFor(({last}) => last?.open === String(!open) &&
        between(last.height, opened.last.height, closed.last.height), 'no intermediate height was available for an in-flight reversal');
      await keyboard();
      const trace = await settle(open, hold);
      verifyFocus(trace, 'reversing');
      assert.ok(trace.clicks.length === 2 && trace.clicks[1].open === String(!open) &&
        between(trace.clicks[1].height, opened.last.height, closed.last.height),
        'Disclosure motion: keyboard reversal did not happen while the panel was in flight');
      const click = trace.clicks[1];
      const travel = opened.last.height - closed.last.height;
      const afterClick = trace.afterClicks[1];
      const firstFrame = trace.frames.find(frame => frame.time >= click.time && frame.open === String(open));
      const knownDuration = Math.min(opened.duration, closed.duration);
      for (const sample of [afterClick, firstFrame]) {
        if (!sample) continue;
        // Allow ordinary easing, slow frames and a shortened return distance.
        // An endpoint restart inside the click still has virtually no elapsed time.
        const elapsed = sample.time - click.time;
        const fraction = 0.22 + elapsed / (knownDuration > 0 ? Math.min(knownDuration / 4, 65) : 25);
        assert.ok(Math.abs(sample.height - click.height) <= travel * fraction + tolerance,
          'Disclosure motion: panel height jumped during an in-flight reversal');
      }
      assert.ok(!trace.stepped, 'Disclosure motion: reversal uses stepped motion');
      assert.ok(sameHeight(trace.last.height, resting.height) && trace.last.shown === resting.shown && trace.last.mark === resting.mark,
        'Disclosure motion: reversal did not return to the requested panel and indicator state');
      await verifyResting(open);
    };

    await reverse(false, closed.last);
    await keyboard();
    await settle(true);
    await reverse(true, opened.last);
    await keyboard();
    await settle(false);
  } finally {
    if (observer) {
      await observer.evaluate(record => record.stop()).catch(() => {});
      await observer.dispose();
    }
    await Promise.all(handles.map(handle => handle.dispose()));
  }
}
