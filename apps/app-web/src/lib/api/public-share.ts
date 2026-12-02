import { publicRuntimeConfig } from "@/lib/runtime-public-config";
/**
 * Public-share SDK — anonymous read of an externally shared doc page.
 *
 * Unlike every other SDK here, these calls use a PLAIN `fetch` (no
 * `authFetch`, no Authorization header, no token refresh): the route is
 * unauthenticated and access is by the link token in the URL. Used by the
 * `/share/[token]` route (its server render plus the client's SSE
 * subscription on `/public/pages/:token/stream`).
 *
 * [COMP:app-web/share-dialog]
 */

import type { Metadata } from "next";
import type { ViewPayload } from "@use-brian/views-renderer";
import { INTERNAL_API_URL } from "@/lib/internal-api-url";
import { SOCIAL_IMAGE_SIZE } from "@/lib/page-social-card";

// The runtime public URL may intentionally be empty in development so browser
// requests stay relative and the Next.js `/api/*` rewrite proxies them.
const API_URL = publicRuntimeConfig().apiUrl ?? "http://localhost:4000";

/**
 * Base URL for a fetch that may run on the SERVER (the `/share/[token]` route
 * is an SSR Server Component, and its client view also re-fetches). A relative
 * URL has no origin to resolve against on the server, so `fetch("/api/...")`
 * throws there. On the client we keep the relative/proxied base (`API_URL`);
 * on the server we use the private machine-to-machine origin.
 */
function fetchApiBase(): string {
  if (typeof window !== "undefined") return API_URL;
  return INTERNAL_API_URL;
}

/** Loose block shape — the public response mirrors the core Block union. */
export type PublicBlock = { kind: string; id: string } & Record<string, unknown>;

/** A read-only comment thread shown on a shared page (Notion-style). */
export type PublicComment = {
  threadId: string;
  anchorBlockId: string | null;
  quote: string | null;
  messages: { author: string; avatar: string | null; body: string; createdAt: string }[];
};

/** The shared page's recording, when it carries one (synthesis anchor or a
 *  manual link) — enough to mount the read-only player + transcript chrome.
 *  The id keys the client player; every public read (media URL, transcript)
 *  re-resolves the share chain server-side, so the id alone grants nothing. */
export type PublicRecording = {
  recordingId: string;
  durationMs: number | null;
  truncated: boolean;
};

export type PublicPage = {
  title: string;
  icon: string | null;
  fullWidth: boolean;
  indexable: boolean;
  /** The resolved visitor role (link grant / published grant / site anchor)
   *  — anything above `view` mounts the guest comment composer. */
  role: "view" | "comment" | "edit" | "full";
  blocks: PublicBlock[];
  payload: ViewPayload;
  /** Read-only existing comments on the page (member + guest), if any. */
  comments?: PublicComment[];
  /** The page's recording (player + transcript + seekable citations), if any. */
  recording?: PublicRecording | null;
  /** Ancestor chain (root → current). Published context: from the topmost
   *  published root, crumbs link to `/share/p/<pageId>`. Token sub-page
   *  context: from the token's root, crumbs link token-scoped
   *  (`/share/<token>`, `/share/<token>/p/<pageId>`). Empty for a link root
   *  that isn't inside any published subtree. */
  breadcrumb?: { pageId: string; title: string; icon: string | null }[];
  /** Custom-domain (site) responses only — the resolved page id. */
  pageId?: string;
  /** Custom-domain responses only — this page's canonical site path. */
  canonicalPath?: string;
  /** Custom-domain responses only — canonical site path per referenced page
   *  (breadcrumb + child_page blocks): `/`, `/<slug>`, or `/p/<id>`. */
  paths?: Record<string, string>;
  /** Workspace mark for the social thumbnail. `url` is the public icon proxy
   *  when a picture is uploaded; `seed` draws the generated landmark otherwise. */
  workspaceIcon?: { url: string | null; seed: number } | null;
};

/** An emoji rendered as an SVG data-URL favicon (Notion uses the page icon). */
function emojiFaviconDataUrl(emoji: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text y=".9em" font-size="90">${emoji}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** First non-empty plain-text block, as a social/SEO description (~160 chars). */
function firstTextSnippet(blocks: PublicBlock[]): string {
  for (const b of blocks) {
    const t = typeof b.text === "string" ? b.text.trim() : "";
    if (t) return t.length > 160 ? `${t.slice(0, 157)}...` : t;
  }
  return "";
}

/**
 * Build Next.js page metadata from a shared page: the page's own title +
 * first-paragraph description, the emoji icon as the favicon (so a shared tab
 * shows the page's identity, not a generic app icon), a square social image
 * when `image` is set, and `noindex` unless the publisher opted into search
 * indexing. Twitter fields are set explicitly so the app-level product card
 * does not remain the thumbnail.
 */
export function buildShareMetadata(
  page: PublicPage | null,
  options?: { fallbackTitle?: string; image?: string; pageUrl?: string },
): Metadata {
  const fallbackTitle = options?.fallbackTitle ?? "Shared page";
  if (!page && !options?.image) return { title: fallbackTitle, robots: { index: false, follow: false } };
  const title = page?.title || fallbackTitle;
  const description = (page ? firstTextSnippet(page.blocks) : "") || title;
  const image = options?.image
    ? [{ url: options.image, width: SOCIAL_IMAGE_SIZE.width, height: SOCIAL_IMAGE_SIZE.height, alt: title }]
    : undefined;
  return {
    title,
    description,
    robots: page?.indexable ? undefined : { index: false, follow: false },
    openGraph: { title, type: "article", description, url: options?.pageUrl, images: image },
    twitter: { card: "summary", title, description, images: image },
    icons: page?.icon ? { icon: emojiFaviconDataUrl(page.icon) } : undefined,
  };
}

type GuestComment = { body: string; createdAt: string };
export type GuestThreadView = {
  threadId: string;
  anchorBlockId: string | null;
  quote: string | null;
  createdAt: string;
  authorName: string | null;
  comments: GuestComment[];
};

/**
 * A public viewer's source: either an "anyone with the link" token (optionally
 * scoped to a sub-page of the shared root via `pageId` — the subtree cascade),
 * or a page published to the web by its id (one universal URL). The viewer
 * components are parameterized over this so the same renderer serves both.
 */
export type PublicSource =
  | { kind: "link"; token: string; pageId?: string }
  | { kind: "published"; pageId: string }
  | {
      kind: "site";
      /** The customer hostname the page is served on. */
      host: string;
      /** The site path being viewed ("" for the root). */
      path: string;
      /** The resolved page id (scopes media/stream for sub-pages). */
      pageId?: string;
    };

type PublicEndpoint =
  | "page" | "stream" | "recording/media-url" | "comment-threads"
  | { media: string } | { fromIndex: number } | { guestSessionToken: string };

function familyPath(source: PublicSource, endpoint: PublicEndpoint): string {
  const encode = encodeURIComponent;
  const family = source.kind === "link" ? `pages/${encode(source.token)}`
    : source.kind === "site" ? `sites/${encode(source.host)}`
    : `published/${encode(source.pageId)}`;
  const root = `/api/public/${family}`;
  if (endpoint === "page" && source.kind === "site") return `${root}/page?path=${encode(source.path)}`;

  const page = source.kind !== "published" && source.pageId ? `page=${encode(source.pageId)}` : "";
  const scope = page ? `?${page}` : "";
  if (typeof endpoint === "string") return root + (endpoint === "page" ? "" : `/${endpoint}`) + scope;
  if ("media" in endpoint) return `${root}/media/${encode(endpoint.media)}${scope}`;
  if ("fromIndex" in endpoint) return `${root}/recording/transcript${scope}${page ? "&" : "?"}fromIndex=${endpoint.fromIndex}`;

  const guest = endpoint.guestSessionToken ? `guestSessionToken=${encode(endpoint.guestSessionToken)}` : "";
  const query = [guest, page].filter(Boolean).join("&");
  return `${root}/comments${query ? `?${query}` : ""}`;
}

async function readJson<T>(url: string, init: RequestInit, error = "Could not load the shared page"): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(error);
  return res.json();
}

export function publicMediaUrlFor(source: PublicSource, blockId: string): string {
  return API_URL + familyPath(source, { media: blockId });
}

export function publicStreamUrlFor(source: PublicSource): string {
  return API_URL + familyPath(source, "stream");
}

/**
 * Mint a playback URL for the shared page's recording — the anonymous twin of
 * the authed `getRecordingMediaUrl`, same response contract so the one player
 * provider consumes both. Plain fetch: access is the share source itself.
 */
export async function getPublicRecordingMediaUrl(
  source: PublicSource,
): Promise<{ url: string; expiresAt: string; mime: string; durationMs: number | null }> {
  return readJson(API_URL + familyPath(source, "recording/media-url"), { cache: "no-store" }, "Could not load the audio");
}

/** One page of the shared recording's transcript (authed-route shape). */
export async function getPublicRecordingTranscript(
  source: PublicSource,
  fromIndex = 0,
): Promise<{
  segments: {
    segment_index: number;
    start_ms: number;
    end_ms: number;
    speaker: string | null;
    segment_text: string;
    kind?: "speech" | "visual";
  }[];
  hasMore: boolean;
  toIndex: number;
}> {
  return readJson(API_URL + familyPath(source, { fromIndex }), { cache: "no-store" }, "Could not load the transcript");
}

export async function fetchPublicPageFor(source: PublicSource, opts?: { signal?: AbortSignal }): Promise<PublicPage | null> {
  if (source.kind === "site") {
    const result = await getSitePage(source.host, source.path, opts);
    if (!result) return null;
    if (result.kind === "redirect") {
      // A live viewer's slug changed under them — follow the new address.
      if (typeof window !== "undefined") window.location.replace(result.location);
      return null;
    }
    return result.page;
  }
  return readPage(source, opts);
}

export type SitePageResult =
  | { kind: "page"; page: PublicPage }
  | { kind: "redirect"; location: string };

async function readPage<T = PublicPage>(source: PublicSource, opts?: { signal?: AbortSignal }): Promise<T | null> {
  try {
    return await readJson<T>(fetchApiBase() + familyPath(source, "page"), { cache: "no-store", signal: opts?.signal });
  } catch {
    return null;
  }
}

/**
 * Fetch a page served on a custom domain by host + site path. Distinguishes
 * a redirect directive (historical slug / canonicalization) from a render;
 * null on any non-200 (unknown host, unpublished, bad path).
 */
export async function getSitePage(
  host: string,
  path: string,
  opts?: { signal?: AbortSignal },
): Promise<SitePageResult | null> {
  const body = await readPage<PublicPage | { redirect: string }>({ kind: "site", host, path }, opts);
  if (body === null || typeof body !== "object") return null;
  if ("redirect" in body && typeof body.redirect === "string") {
    return { kind: "redirect", location: body.redirect };
  }
  return { kind: "page", page: body as PublicPage };
}

/**
 * Fetch a shared page (or, with `pageId`, a sub-page of the shared root).
 * Returns null on any non-200 (revoked / expired / not-public /
 * sharing-disabled / not-a-descendant all 404 server-side). `cache:
 * 'no-store'` so each SSE-triggered re-fetch sees current content.
 */
export async function getPublicPage(
  token: string,
  pageId?: string,
  opts?: { signal?: AbortSignal },
): Promise<PublicPage | null> {
  return readPage({ kind: "link", token, pageId }, opts);
}

/** Fetch a page published to the web by its id (the universal-URL model). */
export async function getPublishedPage(
  pageId: string,
  opts?: { signal?: AbortSignal },
): Promise<PublicPage | null> {
  return readPage({ kind: "published", pageId }, opts);
}

/** Post a new guest comment thread on the viewed page. Returns the (possibly
 *  newly minted) guest session token; null when the source no longer allows
 *  commenting (role dropped to view / unpublished / revoked). `anchorBlockId` +
 *  `quote` make it a RANGE comment on the selected text (omit both for a
 *  page-level comment): the guest can't write the doc, so the quote is the
 *  anchor — both renderers find it inside the block and highlight exactly it. */
export async function postGuestComment(
  source: PublicSource,
  args: {
    guestName: string;
    guestSessionToken?: string;
    body: string;
    anchorBlockId?: string;
    quote?: string;
  },
): Promise<{ threadId: string; guestSessionToken: string } | null> {
  try {
    return await readJson(API_URL + familyPath(source, "comment-threads"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args),
    });
  } catch {
    return null;
  }
}

/** List the guest's own comment threads on the viewed page (scoped by their token). */
export async function listGuestComments(
  source: PublicSource,
  guestSessionToken: string,
): Promise<GuestThreadView[]> {
  try {
    const body = await readJson<{ threads: GuestThreadView[] }>(API_URL + familyPath(source, { guestSessionToken }), {
      cache: "no-store",
    });
    return body.threads ?? [];
  } catch {
    return [];
  }
}
