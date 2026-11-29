"use client";
/** Feed ProseMirror authoring with stable target decorations. [COMP:app-web/feed-composition-editor] */
import { useEffect, useRef, useState } from 'react';
import { FeedEditorToolbar, FeedSelectionActions, type FeedEditorFormat, type FeedPlaceholderAction, type FeedBlockAction } from './editor-toolbar';
import { FeedArticleEmbed, readFeedArticleEmbedInput } from './article-embed';
import { FeedSlashMenu, readFeedSlashQuery, type FeedSlashQuery, type FeedSlashCommand, type FeedSlashMenuHandle } from './editor-slash-menu';
import { createPortal } from 'react-dom';
import { GenerationPlaceholder, FeedGenerationImage, type FeedGenerationControls } from './generation-placeholder';
import { EditorState, NodeSelection, TextSelection, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { EditorView, Decoration, DecorationSet } from '@tiptap/pm/view';
import { baseKeymap, exitCode, newlineInCode, toggleMark, wrapIn } from '@tiptap/pm/commands';
import { wrapInList, splitListItem, liftListItem, sinkListItem } from '@tiptap/pm/schema-list';
import { promptDialog } from '@/components/ui/prompt-dialog';
import { keymap } from '@tiptap/pm/keymap';
import { history, undo, redo, closeHistory } from '@tiptap/pm/history';
import { undoInputRule } from '@tiptap/pm/inputrules';
import { liftTarget } from '@tiptap/pm/transform';
import { feedMarkdownInputRules, feedMarkdownPaste } from './editor-markdown';
import type { Node as PMNode } from '@tiptap/pm/model';
import { feedSchema, feedParagraph, canonicalFeedValue, applyFeedEdits, insertFeedPlaceholder, locateFeedNode, duplicateFeedNode, diffFeedComposition, validateFeedComposition, feedTargetQuote, feedText } from '@use-brian/doc-model';
import { feedMediaSchema, feedNodeSchema, type FeedComposition, type FeedTarget, type FeedEdit, type FeedNode, type FeedAnchor } from '@use-brian/shared';
import { useT } from '@/lib/i18n/client';
import { ACCEPTED_MEDIA_MIME } from '@/lib/feed-media';
import { usePostMedia } from '@/lib/use-post-media';
import type { FeedCommentThread } from '@/lib/feed-collaboration';
import styles from './composition-editor.module.css';
export type FeedEditorSelection = { target: FeedTarget; quote: string; caret?: { segmentId: string; blockId: string; offset: number } };
const decorationKey = new PluginKey('feed-comments');
type ArticleInsertionTarget = { blockId: string; before: boolean };

function articleInsertionTarget(state: EditorState): ArticleInsertionTarget | null {
  const block = state.doc.maybeChild(state.selection.$from.index(0));
  return block ? { blockId: block.attrs.id, before: block.isTextblock && block.content.size === 0 } : null;
}

function listDepth(state: EditorState): number {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    const name = $from.node(depth).type.name;
    if (name === 'bulletList' || name === 'orderedList') return depth;
  }
  return 0;
}
function cleanNode(node: PMNode): FeedNode {
  const json = node.toJSON();
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    const result = Object.fromEntries(Object.entries(value).filter(([key, v]) => v !== null && !(key === 'marks' && Array.isArray(v) && !v.length)).map(([key, v]) => [key, clean(v)]));
    if ((result.type === 'paragraph' || result.type === 'heading' || result.type === 'codeBlock') && !result.content) result.content = [];
    return result;
  };
  return clean(json) as FeedNode;
}
function feedSelectionFromEditor(state: EditorState, segmentId: string, composition: FeedComposition): FeedEditorSelection {
  const spans: Array<{ segmentId: string; blockId: string; from: number; to: number }> = [];
  const { from, to } = state.selection;
  let block: { id: string; pos: number; text: boolean } | null = null;
  state.doc.descendants((node, pos) => {
    if (node.isBlock && node.attrs.id && from >= pos && from <= pos + node.nodeSize) block = { id: node.attrs.id, pos, text: node.isTextblock };
    if (node.isTextblock && node.attrs.id && from < pos + 1 + node.content.size && to > pos + 1) spans.push({ segmentId, blockId: node.attrs.id, from: Math.max(0, from - pos - 1), to: Math.min(node.content.size, to - pos - 1) });
  });
  const found = block as { id: string; pos: number; text: boolean } | null;
  const target: FeedTarget = spans.length && from !== to ? { kind: 'range', spans } : found ? { kind: 'block', segmentId, blockId: found.id } : { kind: 'post' };
  return { target, quote: feedTargetQuote(composition, target), ...(found?.text ? { caret: { segmentId, blockId: found.id, offset: Math.max(0, from - found.pos - 1) } } : {}) };
}
export function CompositionEditor(props: {
  generation?: FeedGenerationControls; composition: FeedComposition; readOnly?: boolean; threads: FeedCommentThread[]; draftAnchor?: FeedAnchor | null;
  pendingLocalSave?: boolean;
  articleEditor?: boolean;
  articleEmbedsActive?: boolean;
  articleToolbarHost?: HTMLElement | null;
  onEdit: (edits: FeedEdit[]) => void; onSelection: (selection: FeedEditorSelection) => void;
  onAction: (action: 'comment' | 'suggest' | 'ask') => void; onOpenThread: (threadId: string) => void;
}) {
  return <div className="space-y-4" data-feed-composition>
    {props.composition.segments.map((segment, index) => <FeedSegmentEditor key={segment.id} {...props} articleToolbarHost={index === 0 ? props.articleToolbarHost : undefined} segmentId={segment.id} />)}
  </div>;
}

function FeedSegmentEditor(props: Parameters<typeof CompositionEditor>[0] & { segmentId: string }) {
  const t = useT().feedCollaboration; const host = useRef<HTMLDivElement>(null); const viewRef = useRef<EditorView | null>(null); const latest = useRef(props); latest.current = props;
  const [slotMounts, setSlotMounts] = useState<{ id: string; dom: HTMLElement; node: FeedNode }[]>([]);
  const frameRef = useRef<HTMLDivElement>(null);
  const [selectionTop, setSelectionTop] = useState<number | null>(null);
  const [selectionBelow, setSelectionBelow] = useState(false);
  const [formatting, setFormatting] = useState<Partial<Record<FeedEditorFormat, boolean>>>({});
  const { upload, uploading } = usePostMedia(props.generation?.workspaceId ?? '');
  const imageInput = useRef<HTMLInputElement>(null);
  const imageTarget = useRef<ArticleInsertionTarget | null>(null);
  const [imageError, setImageError] = useState(false);
  const [embedError, setEmbedError] = useState(false);
  const local = useRef(props.composition); const lastEmitted = useRef('');
  const hasLocalTyping = useRef(false);
  const [slash, setSlash] = useState<FeedSlashQuery | null>(null);
  const slashMenu = useRef<FeedSlashMenuHandle>(null);
  const dismissedSlash = useRef<string | null>(null);
  function syncSlash(view: EditorView) {
    const query = readFeedSlashQuery(view.state);
    if (!query) dismissedSlash.current = null;
    const next = !latest.current.readOnly && view.hasFocus() && !view.composing && query?.blockId !== dismissedSlash.current ? query : null;
    setSlash(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
  }
  function dismissSlash() { dismissedSlash.current = slash?.blockId ?? null; setSlash(null); }
  const decorations = (doc: PMNode) => {
    const output: Decoration[] = [];
    const anchors = [...latest.current.threads.filter(thread => !thread.resolved).map(thread => ({ id: thread.id, anchor: thread.anchor })), ...(latest.current.draftAnchor ? [{ id: 'draft', anchor: latest.current.draftAnchor }] : [])];
    doc.descendants((node, pos) => {
      if (!node.attrs.id) return;
      for (const item of anchors) {
        const { target, state } = item.anchor; if (state === 'detached') continue;
        if (target.kind === 'block' && target.segmentId === props.segmentId && target.blockId === node.attrs.id) output.push(Decoration.node(pos, pos + node.nodeSize, { class: 'bg-amber-100/60 dark:bg-amber-900/30', 'data-feed-thread': item.id }));
        if (target.kind === 'range' && node.isTextblock) for (const span of target.spans) if (span.segmentId === props.segmentId && span.blockId === node.attrs.id && span.to > span.from && span.to <= node.content.size) output.push(Decoration.inline(pos + 1 + span.from, pos + 1 + span.to, { class: 'bg-amber-200/60 dark:bg-amber-800/50 rounded-sm', 'data-feed-thread': item.id }));
      }
    });
    return DecorationSet.create(doc, output);
  };
  useEffect(() => {
    if (!host.current) return;
    const segment = latest.current.composition.segments.find(s => s.id === props.segmentId)!;
    local.current = latest.current.composition;
    function mountPortalNode(node: PMNode, dom: HTMLElement, stopEvent?: (event: Event) => boolean) {
      const blockId = String(node.attrs.id);
      dom.contentEditable = 'false';
      dom.dataset.blockId = blockId;
      let renderedNode = node;
      setSlotMounts(mounts => [...mounts.filter(mount => mount.id !== blockId), { id: blockId, dom, node: cleanNode(node) }]);
      return {
        dom,
        update(next: PMNode) {
          if (next.type !== node.type || next.attrs.id !== blockId) return false;
          if (!renderedNode.eq(next)) {
            renderedNode = next;
            setSlotMounts(mounts => mounts.map(mount => mount.dom === dom ? { ...mount, node: cleanNode(next) } : mount));
          }
          return true;
        },
        stopEvent,
        ignoreMutation: () => true,
        destroy() { setSlotMounts(mounts => mounts.filter(mount => mount.dom !== dom)); },
      };
    }
    const view = new EditorView(host.current, {
      state: EditorState.create({ schema: feedSchema, doc: feedSchema.nodeFromJSON({ type: 'doc', content: segment.content }), plugins: [history(), feedMarkdownInputRules(), feedMarkdownPaste(), keymap({ 'Mod-b': toggleMark(feedSchema.marks.bold!), 'Mod-i': toggleMark(feedSchema.marks.italic!), 'Mod-z': undo, 'Mod-Shift-z': redo, ...baseKeymap, 'Mod-Enter': exitCode, Backspace: (state, dispatch, view) => undoInputRule(state, dispatch) || baseKeymap.Backspace!(state, dispatch, view), 'Shift-Enter': (state, dispatch) => {
          if (newlineInCode(state, dispatch)) return true;
          dispatch?.(state.tr.replaceSelectionWith(feedSchema.nodes.hardBreak!.create()).scrollIntoView()); return true;
        }, Enter: (state, dispatch, view) => {
          const block = state.selection.$from.parent; const shortcut = /^\/(text|image)(?:[ \t]+(.*))?$/.exec(block.textContent);
          if (shortcut && state.selection.empty && state.selection.$from.parentOffset === block.content.size && block.type.name === 'paragraph' && !latest.current.readOnly) {
            const node: FeedNode = { type: 'generationPlaceholder', attrs: { id: block.attrs.id, kind: shortcut[1] as 'text' | 'image', brief: shortcut[2]?.trim() ?? '', briefRevision: 0, references: [] } };
            insertSlot([{ kind: 'replaceBlock', segmentId: props.segmentId, blockId: block.attrs.id, preimage: cleanNode(block), replacement: [node] }], node.attrs.id); return true;
          }
          return newlineInCode(state, dispatch) || splitListItem(feedSchema.nodes.listItem!)(state, dispatch) || baseKeymap.Enter!(state, dispatch, view);
        }, Tab: sinkListItem(feedSchema.nodes.listItem!), 'Shift-Tab': liftListItem(feedSchema.nodes.listItem!) }), new Plugin({ key: decorationKey, props: { decorations: state => decorations(state.doc) } })] }),
      nodeViews: {
        embed(node) {
          const dom = document.createElement('figure');
          dom.dataset.feedEmbed = '';
          return mountPortalNode(node, dom, event => event.target instanceof Element && Boolean(event.target.closest('a,iframe')));
        },
        ...(props.generation ? {
          generationPlaceholder(node: PMNode) {
            const dom = document.createElement('div');
            dom.dataset.placeholderId = String(node.attrs.id);
            return mountPortalNode(node, dom, () => true);
          },
          image(node: PMNode) {
            return mountPortalNode(node, document.createElement('figure'));
          },
        } : {}),
      },
      editable: () => !latest.current.readOnly,
      attributes: () => ({
        role: 'textbox', 'aria-label': t.editor, 'aria-multiline': 'true',
        class: latest.current.articleEditor
          ? 'min-h-72 outline-none [&_ul]:list-disc [&_ol]:list-decimal'
          : 'min-h-[max(20rem,calc(100dvh-16rem))] py-1 text-base leading-relaxed outline-none [&_p]:my-3 [&>:first-child]:mt-0 [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:text-lg [&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold [&_ul]:list-disc [&_ol]:list-decimal [&_li]:ml-5 [&_blockquote]:border-l-2 [&_blockquote]:pl-4',
      }),
      handleClick(_view, _pos, event) { const hit = (event.target as HTMLElement).closest<HTMLElement>('[data-feed-thread]'); if (hit?.dataset.feedThread && hit.dataset.feedThread !== 'draft') latest.current.onOpenThread(hit.dataset.feedThread); return false; },
      handleKeyDown(_view, event) { return slashMenu.current?.onKeyDown(event) ?? false; },
      handleDOMEvents: {
        // Leave IME confirmation to the browser, without running slash/Enter commands.
        keydown(_view, event) { return event.isComposing; },
        focus(view) { syncSlash(view); return false; },
        blur(_view, event) {
          setSelectionTop(null);
          if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-feed-slash-menu]'))) setSlash(null);
          return false;
        },
        compositionstart() { setSlash(null); return false; },
        compositionend(view) { requestAnimationFrame(() => { if (viewRef.current === view) syncSlash(view); }); return false; },
      },
      dispatchTransaction(transaction: Transaction) {
        if (transaction.docChanged && latest.current.readOnly) return;
        if (transaction.docChanged) {
          // Keep identity steps inside the input-rule transaction so Backspace
          // can reverse the complete shortcut, including its new containers.
          const seen = new Set<string>();
          transaction.doc.descendants((node, pos) => { if (!node.isBlock) return; let blockId = node.attrs.id as string | null; if (!blockId || seen.has(blockId)) { blockId = crypto.randomUUID(); transaction.setNodeMarkup(pos, undefined, { ...node.attrs, id: blockId }); } seen.add(blockId); });
        }
        const next = view.state.apply(transaction);
        view.updateState(next);
        syncSlash(view);
        if (next.selection.empty || latest.current.readOnly || !view.hasFocus()) setSelectionTop(null);
        else {
          const below = next.selection.head < next.selection.anchor;
          let top = 48;
          try { const anchor = view.coordsAtPos(next.selection.anchor); top = (below ? anchor.bottom + 8 : anchor.top - 8) - (frameRef.current?.getBoundingClientRect().top ?? 0); } catch { /* A DOM-less editor still exposes toolbar actions. */ }
          setSelectionBelow(below);
          setSelectionTop(top);
        }
        const active: Partial<Record<FeedEditorFormat, boolean>> = {};
        for (const mark of ['bold', 'italic', 'link'] as const) {
          const type = feedSchema.marks[mark]!;
          active[mark] = next.selection.empty ? Boolean(type.isInSet(next.storedMarks ?? next.selection.$from.marks())) : next.doc.rangeHasMark(next.selection.from, next.selection.to, type);
        }
        for (let depth = next.selection.$from.depth; depth > 0; depth--) {
          const node = next.selection.$from.node(depth);
          const kind = node.type.name;
          if (kind === 'heading') active[latest.current.articleEditor && node.attrs.level > 2 ? 'subheading' : 'heading'] = true;
          if (kind === 'paragraph' || kind === 'bulletList' || kind === 'orderedList' || kind === 'blockquote' || kind === 'codeBlock') active[kind] = true;
        }
        setFormatting(previous => JSON.stringify(previous) === JSON.stringify(active) ? previous : active);
        if (transaction.docChanged) {
          const content: FeedNode[] = []; next.doc.forEach(node => content.push(cleanNode(node)));
          const before = local.current; const composition = validateFeedComposition({ ...before, segments: before.segments.map(s => s.id === props.segmentId ? { ...s, content } : s) });
          const edits = diffFeedComposition(before, composition); local.current = composition; lastEmitted.current = JSON.stringify(composition); hasLocalTyping.current = true;
          if (edits.length) latest.current.onEdit(edits);
        }
        latest.current.onSelection(feedSelectionFromEditor(next, props.segmentId, local.current));
      },
    });
    viewRef.current = view;
    return () => { view.destroy(); viewRef.current = null; };
  }, [props.segmentId, t.editor]);
  useEffect(() => {
    const view = viewRef.current; if (!view) return;
    const serialized = JSON.stringify(props.composition);
    const preserveTyping = props.pendingLocalSave && hasLocalTyping.current;
    if (!preserveTyping && serialized !== lastEmitted.current && serialized !== JSON.stringify(local.current)) {
      const segment = props.composition.segments.find(s => s.id === props.segmentId); if (!segment) return;
      const doc = feedSchema.nodeFromJSON({ type: 'doc', content: segment.content });
      if (!doc.eq(view.state.doc)) view.updateState(EditorState.create({ schema: feedSchema, doc, plugins: view.state.plugins }));
    }
    if (!preserveTyping) local.current = props.composition;
    if (!props.pendingLocalSave) hasLocalTyping.current = false;
    view.setProps({ editable: () => !latest.current.readOnly }); view.dispatch(view.state.tr.setMeta(decorationKey, true));
  }, [props.composition, props.threads, props.draftAnchor, props.readOnly, props.articleEditor, props.pendingLocalSave, props.segmentId]);
  async function formatLink(view: EditorView) {
    const href = await promptDialog({ title: t.link, placeholder: t.linkPlaceholder, confirmLabel: t.accept, cancelLabel: t.cancel, allowEmpty: true });
    if (viewRef.current !== view || latest.current.readOnly || href === null || (href && (!/^https?:\/\//i.test(href) || href.length > 2048))) return;
    const { from, to } = view.state.selection;
    try {
      if (href) {
        new URL(href);
        toggleMark(feedSchema.marks.link!, { href })(view.state, view.dispatch);
      } else {
        view.dispatch(view.state.tr.removeMark(from, to, feedSchema.marks.link!));
      }
      view.focus();
    } catch { /* Invalid URL leaves the selected content unchanged. */ }
  }
  function insertArticleBlock(view: EditorView, node: FeedNode, anchor: ArticleInsertionTarget | null, focus: boolean): boolean {
    if (!anchor || viewRef.current !== view || latest.current.readOnly || !latest.current.articleEditor) return false;
    let pos: number | undefined;
    view.state.doc.forEach((block, offset) => {
      if (block.attrs.id === anchor.blockId) pos = anchor.before ? offset : offset + block.nodeSize;
    });
    if (pos === undefined) return false;
    const inserted = feedSchema.nodeFromJSON(node);
    const tr = view.state.tr.insert(pos, inserted);
    const after = pos + inserted.nodeSize;
    if (!tr.doc.resolve(after).nodeAfter?.isTextblock) tr.insert(after, feedSchema.nodeFromJSON(feedParagraph('')));
    if (focus) tr.setSelection(TextSelection.near(tr.doc.resolve(after + 1)));
    view.dispatch(closeHistory(tr));
    if (focus) view.focus();
    return true;
  }
  async function insertEmbed(view: EditorView) {
    const anchor = articleInsertionTarget(view.state);
    setEmbedError(false);
    const input = await promptDialog({ title: t.articleEmbed, description: t.articleEmbedDescription, placeholder: t.articleEmbedUrl, confirmLabel: t.accept, cancelLabel: t.cancel });
    if (!input || viewRef.current !== view || latest.current.readOnly || !latest.current.articleEditor) return;
    const url = readFeedArticleEmbedInput(input);
    const node = feedNodeSchema.safeParse({ type: 'embed', attrs: { id: crypto.randomUUID(), url } });
    setEmbedError(!node.success || !insertArticleBlock(view, node.data, anchor, true));
  }
  function chooseArticleImage() {
    const view = viewRef.current;
    if (!view || latest.current.readOnly || latest.current.generation?.offline || uploading) return;
    imageTarget.current = articleInsertionTarget(view.state);
    if (!imageTarget.current) return;
    setImageError(false);
    imageInput.current?.click();
  }
  async function uploadArticleImage(file: File | undefined) {
    const view = viewRef.current;
    const anchor = imageTarget.current;
    imageTarget.current = null;
    const generation = latest.current.generation;
    if (!file || !view || !anchor || !generation || generation.offline || latest.current.readOnly) return;
    const result = await upload([file]).catch(() => null);
    if (viewRef.current !== view || latest.current.generation?.sessionId !== generation.sessionId || latest.current.readOnly || !latest.current.articleEditor) return;
    const media = feedMediaSchema.safeParse(result?.media[0]);
    const focus = articleInsertionTarget(view.state)?.blockId === anchor.blockId && (view.hasFocus() || document.activeElement === document.body);
    setImageError(!media.success || !insertArticleBlock(view, { type: 'image', attrs: { ...media.data, id: crypto.randomUUID(), placement: 'inline' } }, anchor, focus));
  }
  function format(action: FeedEditorFormat) {
    const view = viewRef.current;
    if (!view || latest.current.readOnly) return;
    const { state } = view;
    const { from, to, $from, $to } = state.selection;
    if (action === 'link') { void formatLink(view); return; }
    if (action === 'embed') { void insertEmbed(view); return; }
    if (action === 'horizontalRule') {
      insertArticleBlock(view, { type: 'horizontalRule', attrs: { id: crypto.randomUUID() } }, articleInsertionTarget(state), true);
      return;
    }
    if (action === 'bold' || action === 'italic') {
      toggleMark(feedSchema.marks[action]!)(state, view.dispatch);
    } else if (action === 'blockquote') {
      const quote = feedSchema.nodes.blockquote!;
      const range = latest.current.articleEditor ? $from.blockRange($to, node => node.type === quote) : null;
      const liftTo = range && liftTarget(range);
      if (range && liftTo !== null) view.dispatch(state.tr.lift(range, liftTo));
      else wrapIn(quote)(state, view.dispatch);
    } else if (action === 'bulletList' || action === 'orderedList') {
      const type = feedSchema.nodes[action]!;
      const depth = latest.current.articleEditor ? listDepth(state) : 0;
      if (depth && $to.pos < $from.after(depth)) {
        const current = $from.node(depth);
        if (current.type === type) liftListItem(feedSchema.nodes.listItem!)(state, view.dispatch);
        else view.dispatch(state.tr.setNodeMarkup($from.before(depth), type, { id: current.attrs.id }));
      } else {
        wrapInList(type)(state, view.dispatch);
      }
    } else {
      const type = action === 'heading' || action === 'subheading' ? 'heading'
        : action === 'codeBlock' && $from.parent.type.name !== 'codeBlock' ? 'codeBlock' : 'paragraph';
      const tr = state.tr.setBlockType(from, to, feedSchema.nodes[type]!, node => ({
        id: node.attrs.id,
        ...(type === 'heading' ? { level: action === 'subheading' ? 3 : 2 } : {}),
      }));
      if (tr.docChanged) view.dispatch(tr);
    }
    view.focus();
  }
  function placeholder(action: FeedPlaceholderAction) {
    const view = viewRef.current; if (!view) return;
    const selected = feedSelectionFromEditor(view.state, props.segmentId, local.current); const convert = action.startsWith('convert'); if (convert && selected.target.kind === 'post') return;
    try {
      const edits = insertFeedPlaceholder(local.current, selected, action.endsWith('Image') ? 'image' : 'text', convert);
      const slot = edits.flatMap(edit => edit.kind === 'insertBlock' ? [edit.node] : edit.kind === 'replaceBlock' ? edit.replacement : []).find(node => node.type === 'generationPlaceholder');
      if (slot) insertSlot(edits, slot.attrs.id);
    } catch { /* Non-text atoms cannot be converted to notes. */ }
  }
  // Insert and continue in one editor transaction, including when there is no
  // trailing paragraph. The ordinary diff still emits canonical typed edits.
  function insertSlot(edits: FeedEdit[], slotId: string, ownHistory = false) {
    const view = viewRef.current; if (!view || latest.current.readOnly) return;
    let composition = applyFeedEdits(local.current, edits).composition;
    const found = locateFeedNode(composition, props.segmentId, slotId);
    const next = found.siblings[found.index + 1];
    if (!next || !['paragraph', 'heading'].includes(next.type)) composition = applyFeedEdits(composition, [{ kind: 'insertBlock', segmentId: props.segmentId, parentId: found.parentId, afterId: slotId, node: feedParagraph('') }]).composition;
    const segment = composition.segments.find(item => item.id === props.segmentId)!;
    const doc = feedSchema.nodeFromJSON({ type: 'doc', content: segment.content });
    const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content);
    let after = 0;
    tr.doc.descendants((node, pos) => { if (node.attrs.id === slotId) after = pos + node.nodeSize; });
    tr.setSelection(TextSelection.create(tr.doc, after + 1));
    view.dispatch(ownHistory ? closeHistory(tr) : tr); view.focus();
  }
  function insertSlashBlock(command: FeedSlashCommand, query: FeedSlashQuery) {
    const view = viewRef.current;
    if (!view || latest.current.readOnly || view.composing || JSON.stringify(readFeedSlashQuery(view.state)) !== JSON.stringify(query)) return;
    const block = view.state.selection.$from.parent;
    if (command === 'text' || command === 'image') {
      const node: FeedNode = { type: 'generationPlaceholder', attrs: { id: query.blockId, kind: command, brief: '', briefRevision: 0, references: [] } };
      insertSlot([{ kind: 'replaceBlock', segmentId: props.segmentId, blockId: query.blockId, preimage: cleanNode(block), replacement: [node] }], query.blockId, true);
    } else {
      const paragraph: FeedNode = { type: 'paragraph', attrs: { id: query.blockId }, content: [] };
      let node: FeedNode = paragraph;
      if (command.startsWith('heading')) node = { type: 'heading', attrs: { id: query.blockId, level: Number(command.slice(-1)) }, content: [] };
      else if (command === 'blockquote') node = { type: 'blockquote', attrs: { id: crypto.randomUUID() }, content: [paragraph] };
      else if (command === 'bulletList' || command === 'orderedList') {
        const content: FeedNode[] = [{ type: 'listItem', attrs: { id: crypto.randomUUID() }, content: [paragraph] }];
        node = command === 'orderedList' ? { type: 'orderedList', attrs: { id: crypto.randomUUID(), start: 1 }, content }
          : { type: 'bulletList', attrs: { id: crypto.randomUUID() }, content };
      }
      const from = view.state.selection.$from.before();
      const tr = view.state.tr.replaceWith(from, view.state.selection.$from.after(), feedSchema.nodeFromJSON(node));
      tr.setSelection(TextSelection.near(tr.doc.resolve(from + 1)));
      view.dispatch(closeHistory(tr)); view.focus();
    }
    setSlash(null);
  }
  function continueAfterSlot(slotId: string) {
    const view = viewRef.current; if (!view || latest.current.readOnly) return;
    let after: number | undefined;
    view.state.doc.descendants((node, pos) => { if (node.attrs.id === slotId) after = pos + node.nodeSize; });
    if (after === undefined) return;
    const tr = view.state.tr;
    if (!tr.doc.resolve(after).nodeAfter?.isTextblock) tr.insert(after, feedSchema.nodeFromJSON(feedParagraph('')));
    tr.setSelection(TextSelection.create(tr.doc, after + 1));
    view.dispatch(tr); view.focus();
  }
  function blockAction(action: FeedBlockAction) {
    const view = viewRef.current; if (!view) return;
    const selected = feedSelectionFromEditor(view.state, props.segmentId, local.current); const blockId = selected.caret?.blockId ?? (selected.target.kind === 'block' ? selected.target.blockId : undefined); if (!blockId) return;
    const { node, siblings, index, parentId } = locateFeedNode(local.current, props.segmentId, blockId);
    if (action === 'duplicate') latest.current.onEdit([{ kind: 'insertBlock', segmentId: props.segmentId, parentId, afterId: blockId, node: duplicateFeedNode(node) }]);
    else if (action === 'deleteBlock') { let position: number | undefined; view.state.doc.descendants((item, pos) => { if (item.attrs.id === blockId) position = pos; }); if (position !== undefined) view.dispatch(view.state.tr.delete(position, position + feedSchema.nodeFromJSON(node).nodeSize)); }
    else if ((action === 'moveUp' && index > 0) || (action === 'moveDown' && index < siblings.length - 1)) latest.current.onEdit([{ kind: 'moveBlock', segmentId: props.segmentId, blockId, parentId, afterId: action === 'moveUp' ? siblings[index - 2]?.attrs.id ?? null : siblings[index + 1]!.attrs.id }]);
  }
  const toolbar = <>
    <FeedEditorToolbar disabled={props.readOnly} active={formatting} onFormat={format} article={props.articleEditor}
      articleImageDisabled={props.generation?.offline || uploading}
      onArticleImage={props.articleEditor && props.generation ? chooseArticleImage : undefined}
      onPlaceholder={placeholder} onBlock={blockAction} focusEditor={() => viewRef.current?.focus()} onAction={props.onAction} />
    {imageError ? <p role="alert" className="mt-1 text-sm text-destructive">{t.articleImageFailed}</p> : null}
    {embedError ? <p role="alert" className="mt-1 text-sm text-destructive">{t.articleEmbedFailed}</p> : null}
  </>;
  return <div ref={frameRef} className={`${styles.canvas} relative`} data-feed-segment-editor>
    {props.articleEditor && props.articleToolbarHost ? createPortal(toolbar, props.articleToolbarHost) : toolbar}
    {props.articleEditor && props.generation ? <input ref={imageInput} type="file" accept={ACCEPTED_MEDIA_MIME.join(',')} hidden
      onChange={event => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; void uploadArticleImage(file); }} /> : null}
    {slash && viewRef.current && !props.readOnly ? <FeedSlashMenu ref={slashMenu} view={viewRef.current} query={slash} onSelect={insertSlashBlock} onDismiss={dismissSlash} /> : null}
    <div ref={host} className={styles.surface} data-feed-article-body={props.articleEditor ? '' : undefined} />
    {selectionTop !== null && !props.readOnly ? <div className={`absolute left-2 right-2 z-20 ${selectionBelow ? '' : '-translate-y-full'}`} style={{ top: selectionTop }}><FeedSelectionActions onAction={props.onAction} /></div> : null}
    {slotMounts.map(mount => {
      // The visible editor can be ahead of the saved parent composition. Its
      // node snapshot owns rendering; persistence only gates remote actions.
      const node = mount.node;
      if (node.type === 'embed') {
        const active = Boolean(props.articleEditor && props.articleEmbedsActive !== false && !props.generation?.offline);
        return createPortal(<FeedArticleEmbed url={node.attrs.url} active={active} />, mount.dom, mount.id);
      }
      if (!props.generation) return null;
      if (node.type === 'image') return createPortal(<FeedGenerationImage workspaceId={props.generation!.workspaceId} fileId={node.attrs.fileId} alt={node.attrs.alt ?? ''} />, mount.dom, mount.id);
      if (node.type !== 'generationPlaceholder') return null;
      let savedNode: FeedNode | undefined;
      try { savedNode = locateFeedNode(props.composition, props.segmentId, mount.id).node; } catch { /* A newly inserted marker is still saving. */ }
      const pending = props.generation!.pending || Boolean(props.pendingLocalSave) || !savedNode || canonicalFeedValue(node) !== canonicalFeedValue(savedNode);
      return createPortal(<GenerationPlaceholder slot={node.attrs} segmentId={props.segmentId} controls={{ ...props.generation!, pending }} onEdit={props.onEdit} onContinue={() => continueAfterSlot(mount.id)}
        onSelect={() => { const view = viewRef.current; if (!view) return; let position: number | undefined; view.state.doc.descendants((node, pos) => { if (node.attrs.id === mount.id) position = pos; }); if (position !== undefined && (!(view.state.selection instanceof NodeSelection) || view.state.selection.from !== position)) view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, position))); }} />, mount.dom, mount.id);
    })}

  </div>;
}

/** The accepted outline, including inline images, in document order. */
export function FeedCompositionPreview({ composition, workspaceId, articleEditor, offline }: { composition: FeedComposition; workspaceId: string; articleEditor?: boolean; offline?: boolean }) {
  const renderInline = (node: Extract<FeedNode, { type: 'paragraph' | 'heading' }>) => {
    if (!node.content?.length && articleEditor) return <br />;
    const inline = (node.content ?? []).map((part, index) => {
      if (part.type === 'hardBreak') return <br key={index} />;
      let text: import('react').ReactNode = part.text;
      for (const mark of part.marks ?? []) text = mark.type === 'bold' ? <strong>{text}</strong> : mark.type === 'italic' ? <em>{text}</em> : <a href={mark.attrs.href} rel="noopener noreferrer" className="underline">{text}</a>;
      return <span key={index}>{text}</span>;
    });
    if (articleEditor && node.content?.at(-1)?.type === 'hardBreak') inline.push(<br key="trailing-line" />);
    return inline;
  };
  const render = (node: FeedNode): import('react').ReactNode => {
    if (node.type === 'generationPlaceholder') return null;
    if (node.type === 'image') return <figure key={node.attrs.id} data-block-id={node.attrs.id}><FeedGenerationImage workspaceId={workspaceId} fileId={node.attrs.fileId} alt={node.attrs.alt ?? ''} /></figure>;
    if (node.type === 'paragraph') return <p key={node.attrs.id} data-block-id={node.attrs.id}>{renderInline(node)}</p>;
    if (node.type === 'heading') {
      const Heading = `h${node.attrs.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      if (articleEditor) return <Heading key={node.attrs.id} data-block-id={node.attrs.id}>{renderInline(node)}</Heading>;
      return <div key={node.attrs.id} data-block-id={node.attrs.id} role="heading" aria-level={node.attrs.level} className="text-xl font-semibold">{renderInline(node)}</div>;
    }
    if (node.type === 'codeBlock') {
      const code = feedText(node);
      return <pre key={node.attrs.id} data-block-id={node.attrs.id}><code>{code}{!code || code.endsWith('\n') ? <br /> : null}</code></pre>;
    }
    if (node.type === 'horizontalRule') return <hr key={node.attrs.id} data-block-id={node.attrs.id} />;
    if (node.type === 'embed') return <figure key={node.attrs.id} data-block-id={node.attrs.id} data-feed-embed>
      <FeedArticleEmbed url={node.attrs.url} active={Boolean(articleEditor && !offline)} />
    </figure>;
    if (node.type === 'bulletList') return <ul className={articleEditor ? 'list-disc' : 'list-disc pl-5'} key={node.attrs.id} data-block-id={node.attrs.id}>{node.content.map(render)}</ul>;
    if (node.type === 'orderedList') return <ol className={articleEditor ? 'list-decimal' : 'list-decimal pl-5'} start={node.attrs.start} key={node.attrs.id} data-block-id={node.attrs.id}>{node.content.map(render)}</ol>;
    if (node.type === 'listItem') return <li key={node.attrs.id} data-block-id={node.attrs.id}>{node.content.map(render)}</li>;
    return <blockquote className={articleEditor ? undefined : 'border-l-2 pl-4'} key={node.attrs.id} data-block-id={node.attrs.id}>{node.content.map(render)}</blockquote>;
  };
  return <div data-feed-article-body={articleEditor ? '' : undefined}
    className={articleEditor ? 'space-y-6 whitespace-pre-wrap break-words' : 'space-y-6 break-words [&_p]:my-3 [&_figure]:my-4'}>
    {composition.segments.map(segment => <section key={segment.id}>{segment.content.map(render)}</section>)}
  </div>;
}
