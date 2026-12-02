/**
 * Social thumbnail for `/share/[token]`.
 *
 * [COMP:app-web/page-social-image]
 */

import { tokenRoot } from "@/app/share/share-route";

export const dynamic = "force-dynamic";
export const GET = tokenRoot.image;
