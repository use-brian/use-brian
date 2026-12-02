/**
 * Published page route - `/share/p/[pageId]`.
 *
 * The "one universal URL" model: a page published to the web is addressed by
 * its id (no token). Server-rendered for LLM-friendly HTML + OG previews,
 * `noindex` unless the publisher opted into search indexing. Resolves through
 * `getPublishedPage` (active `published` grant + `clearance='public'` + the
 * workspace switch); unpublishing / raising clearance / flipping the switch all
 * 404 immediately. Hands off to the same client view the link route uses.
 *
 * [COMP:app-web/share-dialog]
 */

import { published } from "@/app/share/share-route";

export const generateMetadata = published.metadata;
export default published.Page;
