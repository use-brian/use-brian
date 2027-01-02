// Measure a settled control at the caller's current scroll position. A native
// label may be the intended touch surface for a compact or transparent input.
export async function assertTouchReach(control, {minimum = 44, surface = control} = {}) {
  if (!Number.isFinite(minimum) || minimum <= 0) {
    throw new Error('Touch reach: provide a positive minimum in CSS pixels');
  }

  let target;
  let result;
  try {
    if (await control.count() !== 1 || await surface.count() !== 1) {
      result = {issue: 'use unique locators for the control and touch surface'};
    } else if (!await control.isEnabled({timeout: 1000})) {
      result = {issue: 'the control is disabled'};
    } else {
      target = await control.elementHandle({timeout: 1000});
      result = await surface.evaluate(measureTouchReach, {control: target, minimum}, {timeout: 1000});
    }
  } catch {
    // Locator and runtime errors can contain private selectors or DOM text.
    result = {issue: 'browser measurement failed for the settled touch surface'};
  } finally {
    await target?.dispose().catch(() => {});
  }
  if (result.issue) throw new Error(`Touch reach: ${result.issue}`);
  return result;
}

async function measureTouchReach(surface, {control, minimum}) {
  if (window !== window.top) return {issue: 'measure a control in the main document'};
  const parent = node => node.assignedSlot ?? node.parentElement ?? node.getRootNode().host;
  const label = surface instanceof HTMLLabelElement ? surface.control : null;
  if (surface !== control && label !== control) {
    return {issue: 'the supplied surface must be the control or its associated native label'};
  }
  if (label?.matches(':disabled')) return {issue: 'the control is disabled'};
  for (let node = control; node; node = parent(node)) {
    if (node.matches('[inert], [aria-disabled="true"]')) return {issue: 'the control is disabled'};
  }
  for (let node = surface; node; node = parent(node)) {
    if (node.matches('[inert]')) return {issue: 'the touch surface is inert'};
  }

  const visibility = {visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true};
  if (!surface.checkVisibility(visibility)) return {issue: 'the touch surface is hidden'};
  const view = window.visualViewport;
  const viewportRect = () => ({left: view.offsetLeft, top: view.offsetTop,
    right: view.offsetLeft + view.width, bottom: view.offsetTop + view.height});
  const initialViewport = viewportRect();
  const initialBounds = surface.getBoundingClientRect();
  const initialRects = Array.from(surface.getClientRects());

  // Intersection geometry accounts for clipping by nested scrollports.
  const measured = await new Promise(resolve => {
    const observer = new IntersectionObserver(([entry]) => {
      clearTimeout(timeout);
      observer.disconnect();
      resolve(entry);
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, 1000);
    observer.observe(surface);
  });
  if (!measured) return {issue: 'clipping could not be measured'};

  const differs = (a, b) => ['top', 'left', 'bottom', 'right'].some(edge => Math.abs(a[edge] - b[edge]) > 1 / 64);
  if (control.matches(':disabled') || label?.matches(':disabled')) return {issue: 'the control is disabled'};
  const rects = Array.from(surface.getClientRects());
  if (differs(initialBounds, measured.boundingClientRect) || differs(initialBounds, surface.getBoundingClientRect()) ||
    differs(initialViewport, viewportRect()) || initialRects.length !== rects.length ||
    rects.some((rect, index) => differs(rect, initialRects[index])) ||
    (label && surface.control !== label) || !control.isConnected || !surface.checkVisibility(visibility)) {
    return {issue: 'the touch surface changed during measurement. Wait for the state to settle and recheck'};
  }

  const clipping = measured.intersectionRect;
  const radius = minimum / 2;
  const regions = [];
  let widest = 0;
  let tallest = 0;
  for (const rect of rects) {
    const left = Math.max(rect.left, clipping.left, initialViewport.left);
    const top = Math.max(rect.top, clipping.top, initialViewport.top);
    const right = Math.min(rect.right, clipping.right, initialViewport.right);
    const bottom = Math.min(rect.bottom, clipping.bottom, initialViewport.bottom);
    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);
    widest = Math.max(widest, width);
    tallest = Math.max(tallest, height);
    const expandX = width < minimum;
    const expandY = height < minimum;
    if (!expandX && !expandY) {
      regions.push({left, top, maxX: width - minimum, maxY: height - minimum});
      continue;
    }
    // Descendants and pseudo-elements can extend a compact control's hit area.
    // Anchor the candidate center in its visible box, one fragment at a time.
    // Overflow and adjacent actions are still resolved by browser hit testing.
    if (rects.length !== 1 || !width || !height ||
      (expandX && rect.width >= minimum) || (expandY && rect.height >= minimum)) continue;
    const startX = expandX ? Math.max(left - radius, initialViewport.left) : left;
    const startY = expandY ? Math.max(top - radius, initialViewport.top) : top;
    const endX = expandX ? Math.min(right - radius, initialViewport.right - minimum) : right - minimum;
    const endY = expandY ? Math.min(bottom - radius, initialViewport.bottom - minimum) : bottom - minimum;
    if (endX >= startX && endY >= startY) {
      regions.push({left: startX, top: startY, maxX: endX - startX, maxY: endY - startY, rect, expandX, expandY});
    }
  }
  const sizeIssue = () =>
    ({issue: `provide at least ${minimum} × ${minimum} CSS px in one exposed hit area (visible width up to ${widest} px, height up to ${tallest} px)`});
  if (!regions.length) return sizeIssue();

  const root = surface.getRootNode();
  const independent = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary', 'label',
    '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])',
    ...['button', 'link', 'checkbox', 'radio', 'option'].map(role => `[role="${role}"]`),
  ].join(',');
  const ownsHit = (node, owner, checkDescendants) => {
    for (; node; node = parent(node)) {
      if (node === owner) return true;
      if (checkDescendants && node.matches(independent)) return false;
    }
    return false;
  };
  const receivesPointer = (x, y) => {
    const hit = root.elementFromPoint(x, y);
    if (!hit || !(ownsHit(hit, surface, true) || label && ownsHit(hit, label, true))) return false;
    for (let host = root.host; host; host = host.getRootNode().host) {
      if (!ownsHit(host.getRootNode().elementFromPoint(x, y), host, false)) return false;
    }
    return true;
  };

  // Sample an inscribed circle so round controls need not hit at the corners.
  // Keep a small inset for fractional layout and browser edge rounding.
  const sampleRadius = radius - Math.min(1, minimum / 4);
  const sampleOffsets = subdivisions => {
    const deltas = Array.from({length: 2 * subdivisions + 1}, (_, i) =>
      sampleRadius * (i - subdivisions) / subdivisions);
    return deltas.flatMap(x => deltas.filter(y => Math.hypot(x, y) <= sampleRadius).map(y => ({x, y})));
  };
  const coarse = [{x: 0, y: 0}, {x: -sampleRadius, y: 0}, {x: sampleRadius, y: 0},
    {x: 0, y: -sampleRadius}, {x: 0, y: sampleRadius},
    ...sampleOffsets(Math.min(8, Math.max(1, Math.ceil(minimum / 8))))];
  // Use at most one CSS pixel between points at normal target sizes. Cap the
  // sample set for larger custom minimums so ordinary measurement stays bounded.
  const fine = sampleOffsets(Math.min(64, Math.max(1, Math.ceil(sampleRadius))));
  const points = new Map();
  const checked = new Set();
  let hitTests = 0;
  let remainingSamples = 200_000;
  let exhausted = false;
  const checkPoint = (x, y) => {
    if (remainingSamples-- <= 0) {
      exhausted = true;
      return false;
    }
    let row = points.get(y);
    if (!row) points.set(y, row = new Map());
    if (row.has(x)) return row.get(x);
    if (hitTests >= 20_000) {
      exhausted = true;
      return false;
    }
    hitTests++;
    const receives = receivesPointer(x, y);
    row.set(x, receives);
    return receives;
  };
  const meetsReach = (x, y, {rect, expandX, expandY}) => {
    const key = `${x},${y}`;
    if (checked.has(key)) return false;
    checked.add(key);
    if (rect) {
      // Require an owned point beyond the real box on each undersized axis.
      // This prevents the circular sampling inset from accepting a bare,
      // slightly undersized control.
      const centerX = x + radius;
      const centerY = y + radius;
      const edge = Math.min(1, radius);
      if (expandX && !(checkPoint(rect.left - edge, centerY) || checkPoint(rect.right + edge, centerY))) return false;
      if (expandY && !(checkPoint(centerX, rect.top - edge) || checkPoint(centerX, rect.bottom + edge))) return false;
    }
    const test = point => checkPoint(x + radius + point.x, y + radius + point.y);
    return coarse.every(test) && fine.every(test);
  };
  function* starts(excess, step) {
    yield excess / 2;
    if (!excess) return;
    yield 0;
    yield excess;
    for (let offset = step; offset < excess; offset += step) {
      if (offset !== excess / 2) yield offset;
    }
  }
  // Look across the whole fragment before refining nearby candidates. Follow
  // the sparse scan with progressively closer starts when the clear area is tight.
  let area;
  search: for (const step of [Infinity, 16, 4, 1]) {
    for (const region of regions) {
      const {left, top, maxX, maxY} = region;
      for (const x of starts(maxX, step)) {
        for (const y of starts(maxY, step)) {
          const startX = left + x;
          const startY = top + y;
          if (meetsReach(startX, startY, region)) {
            area = {x: startX, y: startY};
            break search;
          }
          if (exhausted) break search;
        }
      }
    }
  }
  if (exhausted) {
    return {issue: `could not verify pointer input across a sampled ${minimum} × ${minimum} CSS px footprint within the measurement budget`};
  }
  if (!area) {
    if (regions.every(region => region.rect)) return sizeIssue();
    return {issue: `the touch surface does not receive pointer input across a sampled ${minimum} × ${minimum} CSS px footprint`};
  }
  return {viewport: {width: view.width, height: view.height}, hit: {
    x: area.x - initialViewport.left,
    y: area.y - initialViewport.top,
    width: minimum,
    height: minimum,
  }};
}
