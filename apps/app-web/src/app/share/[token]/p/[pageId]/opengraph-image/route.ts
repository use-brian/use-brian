/**
 * Social thumbnail for a token sub-page `/share/[token]/p/[pageId]`.
 *
 * [COMP:app-web/page-social-image]
 */

import { tokenSubpage } from "@/app/share/share-route";

export const dynamic = "force-dynamic";
export const GET = tokenSubpage.image;
