"use client";

import { useCallback, useEffect, useState } from "react";
import { postGuestComment, type PublicSource } from "@/lib/api/public-share";

export const GUEST_NAME_MAX_LENGTH = 80;

/** The share identity a guest's name + token are stored under: the token for
 *  a link, the hostname for a site, and the published ROOT for the universal
 *  URL (so navigating the published subtree keeps the guest's identity). */
export function guestIdentityKey(source: PublicSource, rootPageId?: string): string {
  if (source.kind === "link") return `link:${source.token}`;
  if (source.kind === "site") return `site:${source.host}`;
  return `published:${rootPageId ?? source.pageId}`;
}

/** Window event fired when a guest's session token is minted, so every
 *  composer on the page (the page-level section + the selection composer)
 *  learns the identity at once — they share one name and one token. */
const GUEST_TOKEN_EVENT = "doc:share-guest-token";

/**
 * The display name stays in composer state. Only the minted session token
 * is stored under the share identity key and broadcast to other composers.
 */
export function useGuestIdentity(identityKey: string): {
  guestToken: string | null;
  adopt: (token: string) => void;
  name: string;
  setName: (name: string) => void;
} {
  const storageKey = `doc:share-guest:${identityKey}`;
  const [guestToken, setGuestToken] = useState<string | null>(null);
  const [name, setName] = useState("");

  useEffect(() => {
    const read = () => {
      const saved = typeof window !== "undefined" ? window.sessionStorage.getItem(storageKey) : null;
      setGuestToken(saved);
    };
    read();
    const onMinted = (e: Event) => {
      const key = (e as CustomEvent<{ storageKey: string }>).detail?.storageKey;
      if (key === storageKey) read();
    };
    window.addEventListener(GUEST_TOKEN_EVENT, onMinted);
    return () => window.removeEventListener(GUEST_TOKEN_EVENT, onMinted);
  }, [storageKey]);

  const adopt = useCallback(
    (token: string) => {
      window.sessionStorage.setItem(storageKey, token);
      setGuestToken(token);
      window.dispatchEvent(new CustomEvent(GUEST_TOKEN_EVENT, { detail: { storageKey } }));
    },
    [storageKey],
  );

  return { guestToken, adopt, name, setName };
}

type CommentAnchor = { anchorBlockId: string; quote: string };

export function useGuestCommentComposer(source: PublicSource, identityKey: string) {
  const { guestToken, adopt, name, setName } = useGuestIdentity(identityKey);
  const [body, setBody] = useState("");
  const [posting, setPosting] = useState(false);
  const text = body.trim();
  const guestName = name.trim();
  const canPost = !!text && (!!guestToken || !!guestName);

  async function submit(onSuccess: (token: string) => void | Promise<void>, anchor?: CommentAnchor) {
    if (posting || !canPost) return;
    setPosting(true);
    try {
      const result = await postGuestComment(source, {
        guestName: guestName || "Guest",
        guestSessionToken: guestToken ?? undefined,
        body: text,
        ...anchor,
      });
      if (result) {
        if (!guestToken) adopt(result.guestSessionToken);
        await onSuccess(result.guestSessionToken);
      }
    } finally {
      setPosting(false);
    }
  }

  return { guestToken, name, setName, body, setBody, posting, canPost, submit };
}
