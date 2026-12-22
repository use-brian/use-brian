"use client";
/** Restart-safe unsent text. [COMP:app-web/durable-draft] */
import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { currentOfflineWriteAuthority } from "./application-write-authority";
const DRAFT_PREFIX = "brian:unsent:v1:";
function draftKey(workspaceId: string, composer: string, viewerId?: string): string | null {
  const owner = currentOfflineWriteAuthority(workspaceId);
  if (!owner || viewerId && owner.viewerId !== viewerId) return null;
  return DRAFT_PREFIX + [owner.apiOrigin, owner.viewerId, workspaceId, composer].map(encodeURIComponent).join(":");
}
function read(key: string | null): string {
  try { return key ? localStorage.getItem(key) ?? "" : ""; } catch { return ""; }
}
/**
 * Same-tab mounts of one key (the desktop dock and the mobile drawer, for
 * example) see each other's writes, so a stale sibling cannot overwrite the
 * draft the user is typing in the other one.
 */
type Sibling = (key: string, text: string) => void;
const siblings = new Map<string, Set<Sibling>>();
function subscribeSiblings(key: string, sibling: Sibling): () => void {
  const set = siblings.get(key) ?? new Set<Sibling>();
  set.add(sibling);
  siblings.set(key, set);
  return () => {
    set.delete(sibling);
    if (set.size === 0 && siblings.get(key) === set) siblings.delete(key);
  };
}
function notifySiblings(key: string, text: string, source: Sibling): void {
  for (const sibling of [...(siblings.get(key) ?? [])]) if (sibling !== source) sibling(key, text);
}
export function useDurableDraft(workspaceId: string, composer: string, viewerId?: string) {
  const requested = draftKey(workspaceId, composer, viewerId);
  // Keep the same editor (and the in-flight send's setter) across an explicit
  // adoption. A normal navigation or identity change retires that editor.
  const owner = useRef({ key: requested, from: null as string | null });
  if (requested === owner.current.key) owner.current.from = null;
  else if (!requested || requested !== owner.current.from) owner.current = { key: requested, from: null };
  const editor = owner.current;
  const key = editor.key;
  const [state, setState] = useState(() => ({ key, text: read(key), failed: false }));
  const current = useRef(state);
  if (current.current.key !== key) current.current = { key, text: read(key), failed: false };
  const displayed = current.current;
  const siblingRef = useRef<Sibling | null>(null);
  if (!siblingRef.current) {
    siblingRef.current = (owner, text) => {
      if (current.current.key !== owner) return;
      current.current = { key: owner, text, failed: false };
      setState(current.current);
    };
  }
  useEffect(() => (key ? subscribeSiblings(key, siblingRef.current!) : undefined), [key]);
  const set = useCallback((value: SetStateAction<string>) => {
    // A callback retained by an old request cannot clear the new identity's draft.
    if (owner.current !== editor || requested !== draftKey(workspaceId, composer, viewerId)) return;
    const key = editor.key;
    const text = typeof value === "function" ? value(current.current.text) : value;
    let failed = false;
    try {
      if (!key) throw new Error("No draft owner");
      if (text) localStorage.setItem(key, text); else localStorage.removeItem(key);
    } catch { failed = true; }
    current.current = { key, text, failed }; setState(current.current);
    if (key) notifySiblings(key, text, siblingRef.current!);
  }, [editor, requested, workspaceId, composer, viewerId]);
  const adopt = useCallback((destination: string, moveTray?: () => boolean): boolean => {
    if (!requested || owner.current !== editor || editor.key !== requested ||
      requested !== draftKey(workspaceId, composer, viewerId)) return false;
    const target = draftKey(workspaceId, destination, viewerId);
    if (!target || target === requested) return false;
    const text = current.current.text;
    let failed = false;
    try {
      if (localStorage.getItem(target)) return false;
    } catch { return false; } // Cannot establish that the destination is empty.
    if (moveTray && !moveTray()) return false;
    try {
      // Write first. A quota failure must leave the restart copy at the source.
      if (text) localStorage.setItem(target, text);
      localStorage.removeItem(requested);
    } catch { failed = true; }
    editor.from = requested;
    editor.key = target;
    current.current = { key: target, text, failed };
    setState(current.current);
    if (!failed) notifySiblings(requested, "", siblingRef.current!);
    notifySiblings(target, text, siblingRef.current!);
    return true;
  }, [editor, requested, workspaceId, composer, viewerId]);
  return [displayed.text, set, displayed.failed, adopt] as const;
}
