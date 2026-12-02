/**
 * Public shared-page route — `/share/[token]`.
 *
 * Unauthenticated (outside the `proxy.ts` matcher), server-rendered for
 * LLM-friendly HTML + OG previews, `noindex` by default (per-link opt-in
 * via `indexable`). Fetches the page server-side for the initial render,
 * then hands off to a client view that subscribes over SSE for live updates.
 *
 * [COMP:app-web/share-dialog]
 */

import { tokenRoot } from "@/app/share/share-route";

export const generateMetadata = tokenRoot.metadata;
export default tokenRoot.Page;
