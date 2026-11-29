"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { APP_LEVEL_ASSISTANT_ID } from "@use-brian/shared";
import { buttonVariants } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { officeInputClassName } from "./office-chrome";
import { OfficeTopbar } from "./office-topbar";
import { useT } from "@/lib/i18n/client";
import { importOfficeArtifact, listOfficeImportSources, officeImportFamily, OfficeApiError, uploadOfficeSource, type OfficeImportSource } from "@/lib/office/api";

export function OfficeImport({ workspaceId }: { workspaceId: string }) {
  // Remount the form on workspace changes; in-flight responses cannot cross scopes.
  return <OfficeImportForm key={workspaceId} workspaceId={workspaceId} />;
}

function OfficeImportForm({ workspaceId }: { workspaceId: string }) {
  const t = useT().office;
  const router = useRouter();
  const [sources, setSources] = useState<OfficeImportSource[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [sourceId, setSourceId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const alive = useRef(false);
  const locked = useRef(false);
  const uploaded = useRef<{ file: File; source: Awaited<ReturnType<typeof uploadOfficeSource>> } | null>(null);
  const attempt = useRef<{ signature: string; key: string } | null>(null);
  const source = sources?.find(item => item.id === sourceId);
  const sourceOptions = (sources ?? []).map(item => {
    const sensitivity = item.sensitivity === "public" ? t.sensitivityPublic : item.sensitivity === "confidential" ? t.sensitivityConfidential : t.sensitivityInternal;
    return { value: item.id, label: `${item.title || item.name} (${sensitivity})` };
  });
  const valid = Boolean((file || source) && title.trim() && title.length <= 1000);

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let active = true;
    setSources(null); setLoadFailed(false); setSourceId("");
    void listOfficeImportSources(workspaceId).then(files => { if (active) setSources(files); }).catch(() => { if (active) setLoadFailed(true); });
    return () => { active = false; };
  }, [workspaceId, reload]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!alive.current || locked.current || !valid) return;
    locked.current = true; setBusy(true); setError(null);
    let completed = false;
    try {
      let sourceFileId = source?.id;
      let family = source ? officeImportFamily(source.mime) : null;
      if (file) {
        const result = uploaded.current?.file === file ? uploaded.current.source : await uploadOfficeSource(workspaceId, file);
        if (!alive.current) return;
        uploaded.current = { file, source: result };
        sourceFileId = result.fileId;
        family = result.family === "pdf" ? null : result.family;
      }
      if (!sourceFileId || !family) throw new Error("office_file_type");
      const signature = JSON.stringify([sourceFileId, title.trim(), family]);
      if (attempt.current?.signature !== signature) attempt.current = { signature, key: crypto.randomUUID() };
      const created = await importOfficeArtifact({ workspaceId, assistantId: APP_LEVEL_ASSISTANT_ID, sourceFileId, family, title: title.trim(), idempotencyKey: attempt.current.key });
      if (!alive.current) return;
      router.push(`/w/${workspaceId}/office/${created.artifactId}`);
      completed = true;
    } catch (cause) {
      if (!alive.current) return;
      setError(cause instanceof Error && cause.message === "office_file_type" ? t.importInvalidType
        : cause instanceof OfficeApiError && cause.status === 503 ? t.importUnavailable
        : cause instanceof OfficeApiError && [403, 404, 422].includes(cause.status) ? t.importSourceUnavailable
        : t.importFailed);
    } finally {
      if (alive.current && !completed) { locked.current = false; setBusy(false); }
    }
  }

  return <div className="flex min-h-0 flex-1 flex-col bg-background">
    <OfficeTopbar workspaceId={workspaceId} breadcrumbs={[{ label: t.importOffice }]} />
    <main className="mx-auto w-full max-w-2xl p-4 sm:p-8">
      <h1 className="text-xl font-semibold sm:text-2xl">{t.importOffice}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{t.importDescription}</p>
      <form onSubmit={submit} className="mt-6 space-y-6" aria-busy={busy}>
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          <legend className="mb-3 font-medium">{t.importSource}</legend>
          <div className="space-y-2">
            <label id="office-import-source-label" htmlFor="office-import-source" className="block text-sm font-medium">{t.importExisting}</label>
            <Select items={sourceOptions} value={sourceId || null} disabled={busy || sourceOptions.length === 0} onValueChange={value => {
              const selected = sources?.find(item => item.id === value);
              setSourceId(value ?? ""); setFile(null); setTitle(selected?.title || selected?.name || ""); setError(null);
              if (fileInput.current) fileInput.current.value = "";
            }}>
              <SelectTrigger id="office-import-source" className={`${officeInputClassName} w-full`} aria-labelledby="office-import-source-label" aria-describedby="office-import-existing-notice">
                <SelectValue className="min-w-0 truncate" placeholder={sources === null && !loadFailed ? t.loading : t.importChooseSource} />
              </SelectTrigger>
              <SelectContent alignItemWithTrigger={false}>
                <SelectItem value="">{t.importChooseSource}</SelectItem>
                {sourceOptions.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
              </SelectContent>
            </Select>
            <p id="office-import-existing-notice" className="text-sm text-muted-foreground">{t.importExistingNotice}</p>
            {loadFailed ? <div role="alert" className="text-sm"><p>{t.importSourcesFailed}</p><button type="button" className={buttonVariants({ variant: "outline", size: "sm" })} onClick={() => setReload(value => value + 1)}>{t.importRetrySources}</button></div> : sources?.length === 0 ? <p className="text-sm text-muted-foreground">{t.importNoSources}</p> : null}
          </div>
          <div className="space-y-2">
            <label htmlFor="office-import-file" className="block text-sm font-medium">{t.importDevice}</label>
            <input ref={fileInput} id="office-import-file" type="file" accept=".docx,.xlsx,.pptx" className={`${officeInputClassName} h-auto w-full py-2`} aria-describedby="office-import-device-notice" onChange={event => {
              const selected = event.target.files?.[0] ?? null;
              setFile(selected); setSourceId(""); setTitle(selected?.name.replace(/\.(docx|xlsx|pptx)$/i, "") ?? ""); setError(null);
            }} />
            <p id="office-import-device-notice" className="text-sm text-muted-foreground">{t.importDeviceNotice}</p>
          </div>
          <div className="space-y-2">
            <label htmlFor="office-import-title" className="block text-sm font-medium">{t.importTitle}</label>
            <input id="office-import-title" className={`${officeInputClassName} w-full`} value={title} required maxLength={1000} onChange={event => setTitle(event.target.value)} />
          </div>
        </fieldset>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex flex-wrap gap-3">
          <button type="submit" disabled={!valid || busy} className={buttonVariants()}>{busy ? t.importPending : t.importSubmit}</button>
          <Link href={`/w/${workspaceId}/office`} className={buttonVariants({ variant: "outline" })}>{t.importBack}</Link>
        </div>
      </form>
    </main>
  </div>;
}
