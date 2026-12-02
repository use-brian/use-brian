/**
 * Social thumbnail for a published page `/share/p/[pageId]`.
 *
 * [COMP:app-web/page-social-image]
 */

import { published } from "@/app/share/share-route";

export const dynamic = "force-dynamic";
export const GET = published.image;
