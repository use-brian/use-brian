// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserDocExtensions } from "../doc-schema";

let editor: Editor;
const open = vi.spyOn(window, "open").mockReturnValue(null);

function mount(editable = true) {
  const element = document.body.appendChild(document.createElement("div"));
  editor = new Editor({
    element,
    editable,
    extensions: browserDocExtensions(),
    content: '<ul data-type="taskList"><li data-type="taskItem"><p>Projects</p>'
      + '<ul data-type="taskList"><li data-type="taskItem"><p>'
      + '<a href="https://example.test/first">First</a> · '
      + '<a href="https://example.test/second"><strong>Second</strong></a>'
      + '</p></li></ul></li></ul>',
  });
  return element.querySelector<HTMLElement>("li li a strong")!;
}

function click(target: HTMLElement, init: MouseEventInit = {}) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => {
  editor?.destroy();
  document.body.replaceChildren();
  document.getSelection()?.removeAllRanges();
  open.mockClear();
});

describe("[COMP:app-web/doc-schema] editable Page links", () => {
  it("opens the clicked checklist link, including formatted text inside the second anchor", () => {
    const target = mount();
    expect(click(target)).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://example.test/second", "_blank", "noopener,noreferrer");
  });

  it("keeps text selection, secondary clicks and comment clicks in the editor", () => {
    const target = mount();
    document.getSelection()!.selectAllChildren(target);
    click(target);
    document.getSelection()!.removeAllRanges();
    click(target, { shiftKey: true });
    click(target, { button: 2 });
    target.setAttribute("data-thread-id", "thread");
    click(target);
    expect(open).not.toHaveBeenCalled();
  });

  it("leaves read-only links to the browser", () => {
    expect(click(mount(false))).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("skips a stripped href and blocks unsupported destinations", () => {
    const target = mount();
    const link = target.closest("a")!;
    link.setAttribute("href", "");
    click(target);
    link.setAttribute("href", "file:///example");
    expect(click(target)).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });
});
