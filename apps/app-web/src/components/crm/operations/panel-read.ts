/** Start a panel read now. Effect cleanup ignores subsequent results, not the request itself. */
export function startPanelRead<T>(read: () => Promise<T>, apply: (value: T) => void, setFailed: (failed: boolean) => void) {
  let active = true;
  setFailed(false);
  void read()
    .then((value) => { if (active) apply(value); })
    .catch(() => { if (active) setFailed(true); });
  return () => { active = false; };
}
