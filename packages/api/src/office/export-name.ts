/** Human-readable basenames; immutable copy identity belongs to the directory. */
export function officeExportName(title: string, version: number, extension: string): string {
  if (!Number.isSafeInteger(version) || version < 1 || !/^(docx|xlsx|pptx|pdf)$/.test(extension)) throw new Error('office_export_name_invalid')
  const name = title.normalize('NFKC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120).replace(/[. ]+$/, '') || 'Office export'
  return `${name}-v${version}.${extension}`
}
