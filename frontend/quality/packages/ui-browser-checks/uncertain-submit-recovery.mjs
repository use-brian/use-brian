import {checkHeldSubmitFocus} from './rejected-submit-focus.mjs';

const prefix = 'Submit recovery:';

function validateRecovery({action, feedback, minimum}, page = action?.page?.()) {
  if (!page || action?.page?.() !== page || feedback?.page?.() !== page ||
      !Number.isFinite(minimum) || minimum < 0) {
    throw new Error(`${prefix} supply an action and feedback locator on the submitting page and a nonnegative minimum in CSS pixels`);
  }
}

async function feedbackIssue(feedback) {
  try {
    return await feedback.evaluateAll(async ([message, ...others]) => {
      const visibility = {visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: true};
      if (!message || others.length || window !== window.top || !message.checkVisibility(visibility)) {
        return 'feedback must be one visible message in the main document';
      }

      const intersection = await new Promise(resolve => {
        const observer = new IntersectionObserver(([entry]) => {
          clearTimeout(timer);
          observer.disconnect();
          resolve(entry.intersectionRect);
        });
        const timer = setTimeout(() => {
          observer.disconnect();
          resolve(null);
        }, 1000);
        observer.observe(message);
      });
      if (!intersection) return 'feedback clipping could not be measured';

      const view = window.visualViewport;
      const bounds = {
        left: Math.max(intersection.left, view.offsetLeft),
        top: Math.max(intersection.top, view.offsetTop),
        right: Math.min(intersection.right, view.offsetLeft + view.width),
        bottom: Math.min(intersection.bottom, view.offsetTop + view.height),
      };
      const outside = rect => rect.left < bounds.left - 1 || rect.top < bounds.top - 1 ||
        rect.right > bounds.right + 1 || rect.bottom > bounds.bottom + 1;
      const contains = (owner, node) => {
        for (; node; node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host) {
          if (node === owner) return true;
        }
        return false;
      };
      const color = new OffscreenCanvas(1, 1).getContext('2d', {willReadFrequently: true});
      const painted = element => {
        const style = getComputedStyle(element);
        if (style.opacity === '0' || style.visibility !== 'visible') return false;
        if (style.backgroundImage !== 'none' || /^(IMG|VIDEO|CANVAS|IFRAME|SVG)$/i.test(element.tagName)) return true;
        if (!color) return style.backgroundColor !== 'rgba(0, 0, 0, 0)';
        color.clearRect(0, 0, 1, 1);
        color.fillStyle = style.backgroundColor;
        color.fillRect(0, 0, 1, 1);
        return color.getImageData(0, 0, 1, 1).data[3] > 0;
      };
      const coveredAt = (x, y) => {
        for (let part = message; part; part = part.getRootNode().host) {
          const hits = part.getRootNode().elementsFromPoint(x, y);
          let boundary = hits.findIndex(element => contains(part, element));
          // Status text can intentionally ignore pointer input.
          if (boundary === -1 && getComputedStyle(part).pointerEvents === 'none') {
            boundary = hits.findIndex(element => contains(element, part));
          }
          if (boundary === -1 || hits.slice(0, boundary).some(painted)) return true;
        }
        return false;
      };

      const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
      let hasText = false;
      while (walker.nextNode()) {
        const text = walker.currentNode;
        const start = text.data.search(/\S/);
        if (start === -1 || !text.parentElement.checkVisibility(visibility)) continue;
        const range = document.createRange();
        range.setStart(text, start);
        range.setEnd(text, text.data.trimEnd().length);
        for (const rect of range.getClientRects()) {
          if (rect.width <= 0 || rect.height <= 0) continue;
          hasText = true;
          if (outside(rect)) return 'feedback text is outside the visible viewport or clipped';
          const middle = rect.top + rect.height / 2;
          if ([0.15, 0.5, 0.85].some(fraction => coveredAt(rect.left + fraction * rect.width, middle))) {
            return 'feedback text is covered in the visible viewport';
          }
        }
      }
      return hasText ? undefined : 'feedback must include visible text';
    });
  } catch {
    return 'feedback visibility could not be measured';
  }
}

export async function checkSubmitRecoveryReach(options, assertInitialReach) {
  validateRecovery(options);
  const {action, feedback, minimum} = options;
  const measured = await assertInitialReach(action, {minimum});
  const issue = await feedbackIssue(feedback);
  if (issue) throw new Error(`${prefix} ${issue}`);
  return measured;
}

export async function checkUncertainSubmitRecovery(
  {submit, pending, lose, settled, check, feedback, minimum, key, move},
  assertInitialReach,
) {
  validateRecovery({action: check, feedback, minimum}, submit.page());
  await checkHeldSubmitFocus({submit, pending, release: lose, settled, key, correction: check, move}, {
    prefix: 'Uncertain submit recovery:',
    releaseName: 'lose the response for',
    outcome: 'uncertain',
    focusOutcome: 'the lost response',
    target: 'the recovery action',
    preserveMovedScroll: true,
  });
  if (!move) {
    await checkSubmitRecoveryReach({action: check, feedback, minimum}, assertInitialReach);
  }
}
