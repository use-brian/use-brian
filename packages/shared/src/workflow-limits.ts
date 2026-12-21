/** The editor and the API must agree. A definition can contain at most 50
 * distinct steps; persisted graphs remain readable after a policy change. */
export const WORKFLOW_MAX_STEPS = 50

export function workflowFanOutWidth(raw: string | undefined): number {
  const text = raw?.trim() ?? ''
  const width = Number(text)
  return /^\d+$/.test(text) && width >= 1 && width <= WORKFLOW_MAX_STEPS ? width : 5
}
