// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n/client";
import { en } from "@/lib/i18n/dictionaries/en";
import { StepEditor } from "../step-editor";
import { ScheduleTriggerFields } from "../schedule-trigger-fields";
import { WebhookTriggerFields } from "../webhook-trigger-fields";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const b = en.workflowPage.builder;
let host: HTMLDivElement;
let root: Root;
function mount(panel: ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<I18nProvider locale="en" dict={en}>{panel}</I18nProvider>));
}
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function openMenu(label: string) {
  const trigger = [...host.querySelectorAll<HTMLButtonElement>('[role="combobox"]')]
    .find((node) => node.querySelector("[data-slot=select-value]")?.textContent === label)!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
}
async function choose(option: HTMLElement) {
  await act(async () => option.focus());
  await act(async () => option.click());
}

it("[COMP:app-web/workflow] shows ordered cadence labels and commits the weekly default", async () => {
  const change = vi.fn();
  mount(<ScheduleTriggerFields trigger={{ kind: "schedule", timezone: "UTC", schedule: { type: "daily", time: "12:00" } }} onChange={change} />);
  const options = await openMenu(b.scheduleTypeDaily);
  expect(options.map((node) => node.textContent)).toEqual([
    b.scheduleTypeDaily, b.scheduleTypeWeekly, b.scheduleTypeMonthly, b.scheduleTypeOnce, b.scheduleTypeCron,
  ]);
  await choose(options[1]);
  expect(change).toHaveBeenCalledExactlyOnceWith({ kind: "schedule", timezone: "UTC", schedule: { type: "weekly", days: ["monday"], time: "09:00" } });
});

it("[COMP:app-web/workflow] shows ordered webhook operators and commits their IDs", async () => {
  const change = vi.fn();
  const args = [{ var: "input.status" }, "open"];
  mount(<WebhookTriggerFields trigger={{ kind: "webhook", match: { condition: { "==": args } } }} slug={null} secret={null} onRotate={vi.fn()} onChange={change} />);
  const options = await openMenu(b.webhookFilterOpEquals);
  expect(options.map((node) => node.textContent)).toEqual([
    b.webhookFilterOpEquals, b.webhookFilterOpNotEquals, b.webhookFilterOpGt, b.webhookFilterOpGte,
    b.webhookFilterOpLt, b.webhookFilterOpLte, b.webhookFilterOpContains,
  ]);
  await choose(options[1]);
  expect(change).toHaveBeenCalledExactlyOnceWith({ kind: "webhook", match: { condition: { "!=": args } } });
});

it("[COMP:app-web/workflow] converts step type without losing step identity", async () => {
  const change = vi.fn();
  const step = { type: "tool_call" as const, id: "one", description: "Look up tasks", toolName: "listTasks", arguments: {} };
  mount(<StepEditor step={step} steps={[step]} index={0} total={1} assistants={[]} destinations={[]}
    channelOptions={[]} slackChannels={[]} pages={[]} blueprints={[]} skills={[]} toolGroups={[]}
    onMoveUp={vi.fn()} onMoveDown={vi.fn()} onRemove={vi.fn()} onChange={change} />);
  const options = await openMenu(b.stepTypeToolCall);
  expect(options.map((node) => node.textContent)).toEqual([
    b.stepTypeAssistantCall, b.stepTypeToolCall, b.stepTypeBranch, b.stepTypeWait,
  ]);
  await choose(options[3]);
  expect(change).toHaveBeenCalledExactlyOnceWith({ type: "wait", id: step.id, description: step.description, until: { duration: { minutes: 5 } } });
});
