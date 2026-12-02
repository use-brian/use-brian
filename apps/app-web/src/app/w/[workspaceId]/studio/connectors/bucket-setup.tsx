import { useState } from "react";
import { useT } from "@/lib/i18n/client";
import { isPhoneViewport } from "@/lib/viewport";
import { SetupActions, SetupInput } from "./setup-controls";

// Keep one draft per provider, independent of which row is currently selected.
// Opening the same form again preserves input; cancel and success discard it.
type BucketProvider = "gcs" | "s3";
type BucketCopy = ReturnType<typeof useT>["settings"]["connectors"];
type Field = {
  key: string;
  placeholder: string;
  required?: boolean;
  kind?: "json" | "accessKey" | "secret";
};

function bucketFields(provider: BucketProvider, tc: BucketCopy): Field[] {
  if (provider === "gcs") return [
    { key: "serviceAccountKey", placeholder: tc.gcs.keyPlaceholder, kind: "json", required: true },
    { key: "bucket", placeholder: tc.gcs.bucketPlaceholder, required: true },
    { key: "projectId", placeholder: tc.gcs.projectIdPlaceholder },
  ];
  return [
    { key: "bucket", placeholder: tc.s3.bucketPlaceholder, required: true },
    { key: "region", placeholder: tc.s3.regionPlaceholder },
    { key: "endpoint", placeholder: tc.s3.endpointPlaceholder },
    { key: "accessKeyId", placeholder: tc.s3.accessKeyPlaceholder, kind: "accessKey", required: true },
    { key: "secretAccessKey", placeholder: tc.s3.secretKeyPlaceholder, kind: "secret", required: true },
  ];
}

export function useBucketSetup(provider: BucketProvider) {
  const tc = useT().settings.connectors;
  const fields = bucketFields(provider, tc);
  const [row, setRow] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const valid = fields.every(({ key, required }) => !required || !!values[key]?.trim());
  return {
    provider, row, values, fields, valid, error, setError,
    open(id: string) { setRow(id); setError(null); },
    close() { setRow(null); setValues({}); setError(null); },
    change(key: string, value: string) { setValues((prev) => ({ ...prev, [key]: value })); },
    credentials() {
      // Whitelist the provider fields. Blank optionals are omitted from JSON;
      // S3's secret must be sent verbatim, even though validity ignores whitespace.
      return Object.fromEntries(fields.map(({ key, kind }) => [
        key, kind === "secret" ? values[key] : values[key]?.trim() || undefined,
      ]));
    },
  };
}

export type BucketSetup = ReturnType<typeof useBucketSetup>;

export function BucketSetupForm({ setup, busy, onSubmit }: {
  setup: BucketSetup;
  busy: boolean;
  onSubmit: () => void;
}) {
  const tc = useT().settings.connectors;
  const copy = tc[setup.provider];
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">{copy.formHelp}</p>
      {setup.fields.map(({ key, placeholder, kind }, index) => kind === "json" ? (
        <textarea
          key={key}
          placeholder={placeholder}
          value={setup.values[key] ?? ""}
          onChange={(event) => setup.change(key, event.target.value)}
          rows={4}
          className="w-full text-[16px] md:text-sm font-mono bg-muted/50 border border-border rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/30"
          autoFocus={!isPhoneViewport()}
        />
      ) : (
        <SetupInput
          key={key}
          placeholder={placeholder}
          value={setup.values[key] ?? ""}
          onValueChange={(value) => setup.change(key, value)}
          type={kind === "secret" ? "password" : "text"}
          autoComplete={kind ? "off" : undefined}
          mono={!!kind}
          initialFocus={index === 0}
        />
      ))}
      <p className="text-[11px] text-muted-foreground">{copy.leastPriv}</p>
      <p className="text-[11px] text-muted-foreground">{setup.provider === "gcs" ? tc.gcs.regionNote : tc.s3.endpointNote}</p>
      <SetupActions
        error={setup.error}
        onCancel={setup.close}
        onSubmit={onSubmit}
        disabled={!setup.valid}
        busy={busy}
        busyLabel={copy.validatingBtn}
        submitLabel={copy.connectBtn}
      />
    </div>
  );
}
