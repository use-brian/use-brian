"use client";

/** LinkedIn's long-form canvas header. [COMP:app-web/feed-linkedin-publishing] */
import { useEffect, useRef, useState } from "react";
import { ImagePlus, Pencil, X } from "lucide-react";
import type { FeedLinkedInContext } from "@use-brian/shared";
import { useT } from "@/lib/i18n/client";
import { useDocMedia } from "@/lib/use-doc-media";
import { useFileDrop } from "@/lib/use-file-drop";
import { usePostMedia } from "@/lib/use-post-media";
import { ACCEPTED_MEDIA_MIME } from "@/lib/feed-media";
import { Button } from "@/components/ui/button";
import styles from "./linkedin-article.module.css";

type LongForm = NonNullable<FeedLinkedInContext["longForm"]>;

export function LinkedInArticleHeader({ workspaceId, fields, readOnly, preview, offline, onChange }: {
  workspaceId: string;
  fields: LongForm;
  readOnly: boolean;
  preview: boolean;
  offline: boolean;
  onChange: (patch: Partial<LongForm>) => void;
}) {
  const copy = useT();
  const t = copy.feedLinkedIn;
  const media = useDocMedia(workspaceId, fields.coverFileId ?? null);
  const { upload, uploading } = usePostMedia(workspaceId);
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const canEdit = !readOnly && !preview;
  const active = useRef(false);
  const editable = useRef(!readOnly);
  editable.current = !readOnly;
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  async function chooseCover(file?: File) {
    if (!file || !canEdit || offline) return;
    setError("");
    const result = await upload([file]);
    if (!active.current || !editable.current) return;
    if (result.media[0]) onChange({ coverFileId: result.media[0].fileId });
    else setError(copy.feedPage.postEditor.mediaFailed);
  }

  const drop = useFileDrop(files => void chooseCover(files[0]), { disabled: !canEdit || offline || uploading });
  return <div className={styles.header} data-feed-article-header>
    {(fields.coverFileId || canEdit) && <figure>
      <div className={styles.cover} {...drop.dropProps} data-dragging={drop.isDragging || undefined} aria-busy={uploading}>
        {fields.coverFileId && media.url && <img src={media.url} alt={fields.coverCaption ?? ""} />}
        {fields.coverFileId && !media.url && <span role="status">{media.error ? copy.feedGeneration.imageUnavailable : copy.feedGeneration.loading}</span>}
        {canEdit && <>
          <input ref={picker} type="file" accept={ACCEPTED_MEDIA_MIME.join(",")} hidden
            aria-label={t.chooseCover} onChange={event => { void chooseCover(event.target.files?.[0]); event.target.value = ""; }} />
          <div className={fields.coverFileId ? styles.coverActions : styles.addCover}>
            <Button type="button" variant="outline" disabled={offline || uploading}
              onClick={() => picker.current?.click()} aria-label={fields.coverFileId ? t.chooseCover : t.uploadCover}>
              {fields.coverFileId ? <Pencil aria-hidden /> : <ImagePlus aria-hidden />}
              {fields.coverFileId ? null : t.uploadCover}
            </Button>
            {fields.coverFileId && <Button type="button" variant="outline" disabled={uploading}
              aria-label={copy.feedPage.postEditor.mediaRemove}
              onClick={() => onChange({ coverFileId: null, coverCaption: "" })}><X aria-hidden /></Button>}
          </div>
        </>}
      </div>
      {fields.coverFileId && (canEdit
        ? <ArticleField value={fields.coverCaption ?? ""} label={t.coverCredit} className={styles.caption}
            maxLength={1000} onChange={coverCaption => onChange({ coverCaption })} />
        : fields.coverCaption && <figcaption className={styles.caption}>{fields.coverCaption}</figcaption>)}
    </figure>}
    {error && <p role="alert">{error}</p>}
    {canEdit
      ? <ArticleField value={fields.title} label={t.longFormTitle} className={styles.headline}
          maxLength={2000} onChange={title => onChange({ title })} />
      : <h1 className={styles.headline}>{fields.title}</h1>}
  </div>;
}

// Keep the native caret and IME buffer while a local save or sync returns.
function ArticleField({ value, label, className, maxLength, onChange }: {
  value: string; label: string; className: string; maxLength: number; onChange: (value: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const field = ref.current;
    if (!field) return;
    if (field !== document.activeElement && field.value !== value) field.value = value;
    if (!window.CSS?.supports("field-sizing", "content")) {
      field.style.height = "auto";
      field.style.height = `${field.scrollHeight}px`;
    }
  }, [value]);
  return <textarea ref={ref} defaultValue={value} rows={1} className={className}
    aria-label={label} placeholder={label} maxLength={maxLength}
    onChange={event => onChange(event.target.value)} />;
}
