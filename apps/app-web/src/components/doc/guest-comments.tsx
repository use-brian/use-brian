"use client";

/**
 * Guest comment composer for the public share surfaces (Phase 2).
 *
 * Shown only when the resolved visitor role allows commenting - a token link
 * minted at `comment`, a page published with "Allow comments" (the universal
 * `/share/p/<id>` URL), or a custom-domain site whose anchor is. A guest
 * enters a display name on their first comment; the server mints a
 * guest_session_token which we persist in sessionStorage (keyed per share
 * IDENTITY, not per page, so one name carries across the shared subtree; not
 * localStorage - avoids cross-tab leaks) and reuse for replies + listing. A
 * guest sees only their OWN comments (the server scopes by token); member/AI
 * replies are not shown in Phase 2.
 *
 * [COMP:app-web/share-dialog]
 */

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n/client";
import {
  listGuestComments,
  type GuestThreadView,
  type PublicSource,
} from "@/lib/api/public-share";

import { GUEST_NAME_MAX_LENGTH, useGuestCommentComposer } from "./guest-comment-composer";

export { guestIdentityKey, useGuestIdentity } from "./guest-comment-composer";

export function GuestComments({
  source,
  identityKey,
  onPosted,
}: {
  source: PublicSource;
  identityKey: string;
  /** Fired after a comment lands — the page view re-fetches so the new thread
   *  shows in the rail (a guest's threads are in the public payload). */
  onPosted?: () => void;
}) {
  const t = useT().sharedPage.comments;
  const { guestToken, name, setName, body, setBody, canPost, posting, submit } =
    useGuestCommentComposer(source, identityKey);
  const [threads, setThreads] = useState<GuestThreadView[]>([]);

  // `source` is the route's prop (stable per navigation), so it is a safe dep.
  // Re-lists whenever the token changes — including when the SELECTION
  // composer mints it (the shared identity broadcasts), so a range comment
  // posted up in the text shows in this list too.
  useEffect(() => {
    if (!guestToken) return;
    listGuestComments(source, guestToken).then(setThreads).catch(() => {});
  }, [guestToken, source]);

  function post() {
    return submit(async (token) => {
      setBody("");
      setThreads(await listGuestComments(source, token));
      onPosted?.();
    });
  }

  return (
    <section className="mt-12 border-t border-border pt-6">
      <h2 className="text-sm font-semibold text-muted-foreground">{t.heading}</h2>

      {threads.length > 0 ? (
        <ul className="mt-3 space-y-3">
          {threads.map((th) => (
            <li key={th.threadId} className="rounded-md border border-border p-3">
              {th.quote ? (
                <div className="mb-1 truncate text-xs text-muted-foreground">{th.quote}</div>
              ) : null}
              {th.comments.map((c, i) => (
                <p key={i} className="whitespace-pre-wrap text-sm">
                  {c.body}
                </p>
              ))}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="mt-3 space-y-2">
        {!guestToken ? (
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t.namePlaceholder}
            maxLength={GUEST_NAME_MAX_LENGTH}
            className="w-full rounded-md border border-border bg-background px-3 py-2 text-[16px] md:text-sm"
          />
        ) : null}
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder={t.placeholder}
          rows={3}
          className="w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-[16px] md:text-sm"
        />
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => void post()}
            disabled={posting || !canPost}
            className="inline-flex h-11 items-center rounded-md bg-action px-4 text-sm font-medium text-action-foreground transition-opacity hover:opacity-90 disabled:opacity-50 md:h-8 md:px-3"
          >
            {posting ? t.posting : t.post}
          </button>
        </div>
      </div>
    </section>
  );
}
