/**
 * Token-scoped sub-page route - `/share/[token]/p/[pageId]`.
 *
 * The subtree cascade for link shares: a page shared by token exposes every
 * page nested under it through the SAME token, addressed by the child's id.
 * Resolves through `GET /api/public/pages/:token?page=<pageId>`
 * (`resolveLinkPage`: live link grant + the ROOT still public + the workspace
 * switch + the target being a descendant of the root - revoke / raise the
 * root's clearance / flip the switch all 404 the whole subtree). Unauthed,
 * server-rendered, `noindex` unless the link opted into indexing. Hands off
 * to the same client view the root token route uses.
 *
 * [COMP:app-web/share-dialog]
 */

import { tokenSubpage } from "@/app/share/share-route";

export const generateMetadata = tokenSubpage.metadata;
export default tokenSubpage.Page;
