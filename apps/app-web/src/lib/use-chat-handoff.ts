"use client";

import { useEffect, useRef, useState } from "react";
import {
  CHAT_HANDOFF_EVENT, chatHandoffScope, takeChatHandoff, isPendingChatHandoffFresh,
  resolveChatHandoffAction, type PendingChatHandoff,
} from "./chat-handoff";

type Ports = {
  workspaceId: string; assistantsLoaded: boolean; blocked: boolean;
  activeSessionId: string | null; activeAssistantId: string | null; view: "personal" | "workspace";
  prepare(handoff: PendingChatHandoff): void;
  validateAssistant(id: string): Promise<boolean>;
  send(handoff: PendingChatHandoff): Promise<boolean>;
  prefill(handoff: PendingChatHandoff): void;
  preserveUnsent?(handoff: PendingChatHandoff): void;
};
type Launch = { scope: string; id: string; handoff: PendingChatHandoff };

/** Same hook drives the mounted Chat consumer and its strict-mode transition tests. */
export function useChatHandoff(ports: Ports) {
  const scope = chatHandoffScope(ports.workspaceId);
  const latest = useRef({ ports, scope });
  latest.current = { ports, scope };
  const [queue, setQueue] = useState<Launch[]>([]);
  const [prepared, setPrepared] = useState<string | null>(null);
  const pendingOnExit = useRef(queue);
  pendingOnExit.current = queue;
  const activeLaunch = useRef<string | null>(null);
  const preparing = useRef(new Set<string>()), submitted = useRef(new Set<string>());
  const owns = (entry: Launch) => latest.current.scope === entry.scope &&
    chatHandoffScope(latest.current.ports.workspaceId) === entry.scope;

  useEffect(() => {
    setQueue(previous => previous.some(row => row.scope !== scope) ? previous.filter(row => row.scope === scope) : previous);
    if (!scope) return;
    const receive = (event?: Event) => {
      const workspace = (event as CustomEvent<{ workspaceId?: string }> | undefined)?.detail?.workspaceId;
      if ((workspace && workspace !== ports.workspaceId) || chatHandoffScope(ports.workspaceId) !== scope) return;
      const handoff = takeChatHandoff(ports.workspaceId, Date.now());
      if (!handoff) return;
      const id = `${scope}:${handoff.requestId ?? `${handoff.assistantId}:${handoff.ts}`}`;
      setQueue(previous => previous.some(row => row.id === id) || submitted.current.has(id)
        ? previous : [...previous, { scope, id, handoff }]);
    };
    const clear = () => {
      // Invalidate callbacks synchronously, before React can run cleanup or
      // an outstanding recipient lookup can repopulate a cleared draft.
      for (const row of pendingOnExit.current) submitted.current.add(row.id);
      activeLaunch.current = null;
      pendingOnExit.current = [];
      setQueue([]);
      setPrepared(null);
    };
    receive();
    window.addEventListener(CHAT_HANDOFF_EVENT, receive);
    window.addEventListener("brian:local-data-cleared", clear);
    return () => {
      window.removeEventListener(CHAT_HANDOFF_EVENT, receive);
      window.removeEventListener("brian:local-data-cleared", clear);
    };
  }, [ports.workspaceId, scope]);
  useEffect(() => () => {
    activeLaunch.current = null;
    for (const entry of pendingOnExit.current) {
      if (owns(entry) && !submitted.current.has(entry.id)) latest.current.ports.preserveUnsent?.(entry.handoff);
    }
  }, []);

  const entry = queue[0];
  useEffect(() => {
    if (!entry || !owns(entry) || ports.blocked || !ports.assistantsLoaded || preparing.current.has(entry.id)) return;
    preparing.current.add(entry.id);
    activeLaunch.current = entry.id;
    latest.current.ports.prepare(entry.handoff);
    setPrepared(entry.id);
  }, [entry, scope, ports.blocked, ports.assistantsLoaded]);
  useEffect(() => {
    if (!entry || !owns(entry) || prepared !== entry.id || ports.blocked || !ports.assistantsLoaded ||
      ports.activeSessionId || ports.view !== "personal" || submitted.current.has(entry.id)) return;
    const { id, handoff } = entry;
    let cancelled = false;
    const consume = () => {
      submitted.current.add(id);
      setQueue(previous => previous.filter(row => row.id !== id));
      setPrepared(null);
    };
    const prefill = () => {
      if (activeLaunch.current === id && owns(entry)) latest.current.ports.prefill(handoff);
    };
    void latest.current.ports.validateAssistant(handoff.assistantId).then(async accessible => {
      if (cancelled || submitted.current.has(id) || !owns(entry)) return;
      const current = latest.current.ports;
      const action = resolveChatHandoffAction({ handoff, assistantsLoaded: true,
        assistantIds: accessible ? [handoff.assistantId] : [], activeAssistantId: current.activeAssistantId,
        activeSessionId: current.activeSessionId, view: current.view });
      if (action === "wait" || action === "drop") return;
      // Consume before send: a refresh cannot replay an uncertain transport.
      consume();
      if (!accessible || !isPendingChatHandoffFresh(handoff, current.workspaceId, Date.now())) return prefill();
      try { if (!await current.send(handoff)) prefill(); } catch { prefill(); }
    }).catch(() => {
      if (cancelled || submitted.current.has(id) || !owns(entry)) return;
      consume();
      prefill();
    });
    return () => { cancelled = true; };
  }, [entry, scope, prepared, ports.blocked, ports.assistantsLoaded, ports.activeSessionId, ports.activeAssistantId, ports.view]);
}
