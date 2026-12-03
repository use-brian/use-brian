import { beforeEach, expect, it, vi } from "vitest";
import { authFetch } from "@/lib/auth-fetch";
import { listCrmInvoices, listCrmCustomerAccounts } from "../crm-commercial";
import { listCrmChangeRequests } from "../crm-governed";
import { listCrmReferencesForTarget } from "../crm-references";

vi.mock("@/lib/auth-fetch", () => ({ authFetch: vi.fn() }));
const fetch = vi.mocked(authFetch);
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
beforeEach(() => vi.resetAllMocks());

it.each([
  ["invoices", "invoices?accountId=a+b", "invoices?accountId=c%2Fd", listCrmInvoices],
  ["accounts", "accounts?companyId=a+b&includeArchived=false", "accounts?companyId=c%2Fd&includeArchived=true", listCrmCustomerAccounts],
  ["references", "references?targetId=a+b&includeFormer=true", "references?targetId=a+b&includeFormer=true", () => listCrmReferencesForTarget("w/s", "a b")],
  ["requests", "change-requests?state=draft&targetId=a+b&reviewable=true", "change-requests?state=draft&targetId=a+b&reviewable=true", () => listCrmChangeRequests("w/s", { state: "draft", targetId: "a b", reviewable: true })],
] as const)("reads %s sequentially with exact queries and preserves duplicate rows", async (key, first, second, list) => {
  let release!: (res: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  fetch.mockResolvedValueOnce(response({ [key]: [{ id: 1 }, { id: 2 }] }));
  const input = { companyId: "a b", accountId: "a b", includeArchived: false };
  const result = list("w/s", input);
  expect(fetch).toHaveBeenCalledTimes(1);
  Object.assign(input, { companyId: "c/d", accountId: "c/d", includeArchived: true });
  release(response({ [key]: [{ id: 1 }], nextCursor: "+ /" }));
  await expect(result).resolves.toEqual([{ id: 1 }, { id: 1 }, { id: 2 }]);
  const prefix = "/api/crm/w%2Fs/operations/";
  expect(fetch.mock.calls.map(([url]) => String(url).split(prefix)[1])).toEqual([
    `${first}&limit=100`, `${second}&limit=100&cursor=%2B+%2F`,
  ]);
});

it.each([
  ["missing array", {}, 200], ["invalid array", { invoices: {} }, 200],
  ["empty cursor", { invoices: [], nextCursor: "" }, 200],
  ["non-string cursor", { invoices: [], nextCursor: false }, 200],
  ["repeated cursor", { invoices: [], nextCursor: "one" }, 200],
  ["server error", { error: "denied", reason: "expired" }, 403],
] as const)("rejects a later page: %s", async (_, body, status) => {
  fetch.mockResolvedValueOnce(response({ invoices: [1], nextCursor: "one" }));
  fetch.mockResolvedValueOnce(response(body, status));
  await expect(listCrmInvoices("w", { accountId: "a" })).rejects.toMatchObject({
    name: "CrmReferenceRequestError",
    ...(status === 403 ? { code: "denied", status, details: { reason: "expired" } } : { code: "invalid_response", status: 502 }),
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});
