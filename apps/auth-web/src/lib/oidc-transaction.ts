import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";
import type { PortalConfig } from "./config";
import { parseLastCookie } from "./cookies";
import { safeReturnUrl } from "./origins";

const OIDC_TRANSACTION_COOKIE = "brian_oidc_tx";
export const OIDC_TRANSACTION_MAX_AGE = 600;
const MAX_STANDARD_NEXT_LENGTH = 2048;
const MAX_CONSENT_NEXT_LENGTH = 8192;
const COOKIE_VALUE_LIMIT = 3800;
const CHUNK_COUNT_LIMIT = 4;
const primaryCookie = { name: OIDC_TRANSACTION_COOKIE, path: "/" };
const chunkCookies = Array.from({ length: CHUNK_COUNT_LIMIT }, (_, index) => ({
  name: `${OIDC_TRANSACTION_COOKIE}_${index + 1}`,
  path: "/api/auth/oidc/callback",
}));

export type OidcTransaction = {
  state: string;
  nonce: string;
  verifier: string;
  createdAt: number;
  next?: string;
  selectAccount?: boolean;
};

export function randomBase64Url(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function signature(payload: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(payload).digest();
}

export function serializeOidcTransaction(transaction: OidcTransaction, secret: string): string {
  const payload = Buffer.from(JSON.stringify(transaction)).toString("base64url");
  return `${payload}.${signature(payload, secret).toString("base64url")}`;
}

export function oidcReturnUrl(raw: string | null | undefined, config: PortalConfig) {
  if (raw && raw.length > MAX_CONSENT_NEXT_LENGTH) return { next: null, tooLong: true };
  const next = safeReturnUrl(raw, config);
  if (!next || next.username || next.password) return { next: null, tooLong: false };
  const consent = next.origin === config.appOrigin && next.pathname === "/oauth/authorize";
  const limit = consent ? MAX_CONSENT_NEXT_LENGTH : MAX_STANDARD_NEXT_LENGTH;
  return next.href.length > limit ? { next: null, tooLong: true } : { next, tooLong: false };
}

export function oidcTransactionCookies(transaction: OidcTransaction, secret: string) {
  const raw = serializeOidcTransaction(transaction, secret);
  // Keep the original cookie format for short and already-started sign-ins.
  if (raw.length <= COOKIE_VALUE_LIMIT) return [{ ...primaryCookie, value: raw }];
  const count = Math.ceil(raw.length / COOKIE_VALUE_LIMIT);
  if (count > CHUNK_COUNT_LIMIT) return null;
  return [
    { ...primaryCookie, value: `chunks:${count}` },
    ...chunkCookies.slice(0, count).map((cookie, index) => ({
      ...cookie,
      value: raw.slice(index * COOKIE_VALUE_LIMIT, (index + 1) * COOKIE_VALUE_LIMIT),
    })),
  ];
}

export function readOidcTransaction(header: string, secret: string): OidcTransaction | null {
  const raw = parseLastCookie(header, OIDC_TRANSACTION_COOKIE);
  const chunkCount = /^chunks:([2-4])$/.exec(raw ?? "");
  if (!chunkCount) return raw && raw.length <= 4096 ? parseOidcTransaction(raw, secret) : null;

  const count = Number(chunkCount[1]);
  let assembled = "";
  for (const { name } of chunkCookies.slice(0, count)) {
    const part = parseLastCookie(header, name);
    if (!part || part.length > COOKIE_VALUE_LIMIT) return null;
    assembled += part;
  }
  // Authenticate the full envelope before using any transaction fields.
  return parseOidcTransaction(assembled, secret);
}

export function clearOidcTransaction(response: NextResponse): NextResponse {
  for (const cookie of [primaryCookie, ...chunkCookies]) {
    response.cookies.set({ ...cookie, value: "", maxAge: 0 });
  }
  return response;
}

export function parseOidcTransaction(
  raw: string | null | undefined,
  secret: string,
  now = Date.now(),
): OidcTransaction | null {
  if (!raw || raw.length > COOKIE_VALUE_LIMIT * CHUNK_COUNT_LIMIT) return null;
  const [payload, supplied, ...extra] = raw.split(".");
  if (!payload || !supplied || extra.length > 0) return null;
  let suppliedSignature: Buffer;
  try {
    suppliedSignature = Buffer.from(supplied, "base64url");
  } catch {
    return null;
  }
  const expected = signature(payload, secret);
  if (suppliedSignature.length !== expected.length || suppliedSignature.toString("base64url") !== supplied || !timingSafeEqual(suppliedSignature, expected)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<OidcTransaction>;
    if (
      typeof value.state !== "string" || value.state.length < 32 || value.state.length > 128 ||
      typeof value.nonce !== "string" || value.nonce.length < 32 || value.nonce.length > 128 ||
      typeof value.verifier !== "string" || value.verifier.length < 43 || value.verifier.length > 128 ||
      typeof value.createdAt !== "number" || value.createdAt > now + 30_000 || now - value.createdAt > OIDC_TRANSACTION_MAX_AGE * 1000 ||
      (value.selectAccount !== undefined && typeof value.selectAccount !== "boolean") ||
      (value.next !== undefined && (typeof value.next !== "string" || value.next.length > MAX_CONSENT_NEXT_LENGTH))
    ) return null;
    return value as OidcTransaction;
  } catch {
    return null;
  }
}

export function equalState(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
