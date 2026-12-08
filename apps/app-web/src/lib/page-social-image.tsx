/**
 * Compact square thumbnails for public shares and private handoffs.
 *
 * [COMP:app-web/page-social-image]
 */

import { ImageResponse } from "next/og";
import { pixelLandmarkGrid } from "@use-brian/chat-ui/pixel-landmark";
import type { InternalAliasKind } from "@use-brian/shared/desktop-links";
import {
  SOCIAL_IMAGE_SIZE,
  emojiGraphemes,
  loadEmojiRaster,
  loadWorkspaceIconRaster,
  pageMark,
  workspaceIconSeed,
  workspaceIconUrl,
  type SocialCardInput,
} from "@/lib/page-social-card";
import type { ReactNode } from "react";

const PAPER = "#F6F5F1";
const INK = "#44403C";
const WORKSPACE_BADGE_SIZE = 68;

function Landmark({ seed }: { seed: number }) {
  const { background, cells } = pixelLandmarkGrid(seed);
  const cell = WORKSPACE_BADGE_SIZE / 9;
  return (
    <div
      style={{
        width: WORKSPACE_BADGE_SIZE,
        height: WORKSPACE_BADGE_SIZE,
        background,
        borderRadius: 14,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {cells.map((row, y) => (
        <div key={y} style={{ display: "flex", height: cell }}>
          {row.map((color, x) => (
            <div key={x} style={{ width: cell, height: cell, background: color ?? "transparent" }} />
          ))}
        </div>
      ))}
    </div>
  );
}

function LinkGlyph({ kind }: { kind: InternalAliasKind }) {
  return (
    <svg width="116" height="116" viewBox="0 0 24 24" fill="none"
      stroke={INK} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {kind === "workspace" ? (
        <>
          <rect x="3" y="3" width="7" height="9" rx="1" />
          <rect x="14" y="3" width="7" height="5" rx="1" />
          <rect x="14" y="12" width="7" height="9" rx="1" />
          <rect x="3" y="16" width="7" height="5" rx="1" />
        </>
      ) : (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6M8 12h8M8 16h6" />
        </>
      )}
    </svg>
  );
}

function thumbnailResponse(children: ReactNode, maxAge: number): ImageResponse {
  return new ImageResponse(
    (
      <div style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: PAPER,
      }}>
        {children}
      </div>
    ),
    {
      ...SOCIAL_IMAGE_SIZE,
      headers: { "cache-control": `public, max-age=${maxAge}` },
    },
  );
}

export function renderInternalLinkThumbnail(kind: InternalAliasKind): ImageResponse {
  return thumbnailResponse(<LinkGlyph kind={kind} />, 86400);
}

export async function renderPageSocialImage(page: SocialCardInput | null): Promise<ImageResponse> {
  const mark = pageMark(page?.icon);
  const pictureUrl = workspaceIconUrl(page);
  const emojiRequests = mark.kind === "emoji"
    ? emojiGraphemes(mark.emoji).slice(0, 3).map((grapheme) => loadEmojiRaster(grapheme))
    : [];
  const [picture, emojiImages] = await Promise.all([
    pictureUrl ? loadWorkspaceIconRaster(pictureUrl) : null,
    Promise.all(emojiRequests),
  ]);
  const emojis = emojiImages.filter((src): src is string => Boolean(src));
  const emojiSize = emojis.length > 1 ? 64 : 128;

  return thumbnailResponse(
    <>
      {emojis.length > 0 ? (
        <div style={{ display: "flex", gap: 4, marginBottom: 12 }}>
          {emojis.map((src, index) => (
            <img key={index} src={src} width={emojiSize} height={emojiSize} />
          ))}
        </div>
      ) : <LinkGlyph kind="page" />}
      {page && (
        <div style={{
          display: "flex",
          position: "absolute",
          right: 12,
          bottom: 12,
          border: `4px solid ${PAPER}`,
          borderRadius: 18,
        }}>
          {picture ? (
            <img
              src={picture}
              width={WORKSPACE_BADGE_SIZE}
              height={WORKSPACE_BADGE_SIZE}
              style={{ borderRadius: 14, objectFit: "cover" }}
            />
          ) : <Landmark seed={workspaceIconSeed(page)} />}
        </div>
      )}
    </>,
    60,
  );
}
