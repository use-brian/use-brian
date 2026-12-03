/** One store's synchronous invalidations. Iterate the live Set; errors propagate. */
export function createChangeListeners() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify(): void {
      for (const listener of listeners) listener();
    },
  };
}
