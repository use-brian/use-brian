/** Adapt a context-first client function to a tool port without caching its call-time context. */
export function bindToolCall<Context>(load: () => Promise<Context>) {
  return <Args extends unknown[], Result>(call: (context: Context, ...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => call(await load(), ...args)
}
