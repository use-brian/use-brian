import { beforeEach, describe, expect, it, vi } from "vitest";
import { authFetch } from "@/lib/auth-fetch";
import { retryOfficeImport, importOfficeArtifact, listOfficeImportSources, officeImportFamily, uploadOfficeSource } from "../api";
vi.mock("@/lib/auth-fetch", () => ({ authFetch: vi.fn() }));
const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
beforeEach(() => vi.mocked(authFetch).mockReset());
describe("Office import API", () => {
  it("lists current workspace sources without caching and rejects unsupported MIME", async () => {
    vi.mocked(authFetch).mockResolvedValue(new Response(JSON.stringify({ files: [
      { id: "doc", name: "misleading.xlsx", title: null, mime: docx, sensitivity: "confidential" },
      { id: "pdf", mime: "application/pdf" },
    ] })));
    const files = await listOfficeImportSources("w /&");
    expect(authFetch).toHaveBeenCalledWith(expect.stringContaining("/api/office/import-sources?workspaceId=w+%2F%26"), { cache: "no-store" });
    expect(files).toHaveLength(1);
    expect(officeImportFamily(files[0].mime)).toBe("document");
    expect(files[0].sensitivity).toBe("confidential");
  });
  it("posts the import contract with no implicit sensitivity or template version", async () => {
    vi.mocked(authFetch).mockResolvedValue(new Response(JSON.stringify({ artifactId: "artifact", jobId: "job" }), { status: 202 }));
    const input = { workspaceId: "workspace", assistantId: "primary", sourceFileId: "file", family: "document" as const, title: "Title", idempotencyKey: "retry-key" };
    expect(await importOfficeArtifact(input)).toEqual({ artifactId: "artifact", jobId: "job" });
    expect(authFetch).toHaveBeenCalledWith(expect.stringContaining("/api/office/imports"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
  });
  it("preserves status and server error for useful UI messages", async () => {
    vi.mocked(authFetch).mockResolvedValue(new Response(JSON.stringify({ error: "office_import_source_unavailable" }), { status: 404 }));
    await expect(listOfficeImportSources("workspace")).rejects.toMatchObject({ status: 404, message: "office_import_source_unavailable" });
  });
  it("retries the same job with an authenticated empty JSON body and preserves errors", async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ artifactId: "artifact", jobId: "job /" }, { status: 202 }));
    expect(await retryOfficeImport("job /")).toEqual({ artifactId: "artifact", jobId: "job /" });
    expect(authFetch).toHaveBeenCalledWith(expect.stringContaining("/api/office/imports/job%20%2F/retry"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json({ error: "office_import_retry_conflict" }, { status: 409 }));
    await expect(retryOfficeImport("job")).rejects.toMatchObject({ status: 409, message: "office_import_retry_conflict" });
  });
  it("maps only native Office MIME types", () => {
    expect(officeImportFamily(docx)).toBe("document");
    expect(officeImportFamily("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("spreadsheet");
    expect(officeImportFamily("application/vnd.openxmlformats-officedocument.presentationml.presentation")).toBe("presentation");
    expect(officeImportFamily("application/pdf")).toBeNull();
  });
  it("rejects unsupported local files before uploading", async () => {
    await expect(uploadOfficeSource("workspace", { name: "private.pdf" } as File)).rejects.toThrow("office_file_type");
    expect(authFetch).not.toHaveBeenCalled();
  });
});
