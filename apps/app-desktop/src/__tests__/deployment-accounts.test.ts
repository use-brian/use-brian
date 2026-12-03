import { describe, expect, it } from "vitest";
import { DeploymentAccounts, TargetOperations, deploymentAccountKey, deploymentKey, deploymentKind, type AccountTarget } from "../deployment-accounts.js";
import { parseDesktopConfig } from "../target-store.js";
import type { StoredTokens } from "../desktop-token-store.js";

const cloud: AccountTarget = { kind: "cloud", appUrl: "https://app.usebrian.ai", apiUrl: "https://api.usebrian.ai", auth: "pkce" };
const local: AccountTarget = { kind: "local", appUrl: "http://localhost:3003", apiUrl: "http://localhost:4000", auth: "local-session" };
const tokens = (id: string, refreshToken = "refresh"): StoredTokens => ({
  accessToken: "access",
  refreshToken,
  accessTokenExpiresAt: 1000,
  user: {
    id,
    name: "Example User",
    email: "person@example.com",
    avatarUrl: "https://cdn.example/avatar.png",
  },
});
function setup(available = true, legacy?: unknown) {
  let disk: Buffer = legacy === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(legacy)).reverse();
  const cipher = { isAvailable: () => available, encryptString: (text: string) => Buffer.from(text).reverse(), decryptString: (blob: Buffer) => Buffer.from(blob).reverse().toString() };
  const store = new DeploymentAccounts(cipher, () => disk, (blob) => { disk = blob; });
  return { store, bytes: () => disk, reopen: () => new DeploymentAccounts(cipher, () => disk, (blob) => { disk = blob; }) };
}

describe("[COMP:app-desktop/deployment-accounts] saved sessions", () => {
  it("recovers a token-only row on verified rotation without duplicating or switching accounts", () => {
    const { store, reopen } = setup();
    const old = { ...tokens("member"), user: undefined };
    const recovered = { ...tokens("member", "new"), user: { id: "member", name: "", email: "" } };
    expect(store.put(local, old)).toBe(true);
    expect(store.put(cloud, tokens("elsewhere"))).toBe(true);
    expect(store.rotate(local, { ...old, refreshToken: "stale" }, recovered)).toBeNull();
    expect(store.current(local)?.user).toBeUndefined();
    expect(store.rotate(local, old, recovered)).toEqual(recovered);
    expect(reopen().current(local)?.user).toEqual(recovered.user);
    expect(reopen().rows(local).map(row => row.id)).toEqual(["elsewhere", "member"]);
    expect(store.rotate(local, recovered, tokens("other"))).toBeNull();
    expect(store.current(local)?.user).toEqual(recovered.user);
  });

  it("isolates blank legacy IDs until their own refresh supplies a verified ID", () => {
    const unnamed = tokens("  ", "first");
    const anonymous = { ...tokens("second", "second"), user: undefined };
    const known = tokens("healthy", "third");
    const targetKey = deploymentKey(local);
    const oldKey = JSON.stringify([targetKey, "  "]);
    const { store, reopen } = setup(true, { version: 1, entries: [unnamed, anonymous, known].map(tokens => ({ target: local, tokens })),
      active: { [targetKey]: oldKey }, order: [oldKey] });
    const old = store.current(local)!;
    expect(old.user).toBeUndefined();
    expect(store.rows(local).map(row => row.id)).toEqual(["", "", "healthy"]);
    const pending = { ...anonymous, refreshToken: "still-unidentified" };
    const rotated = store.rotate(local, old, pending)!;
    expect(rotated.legacyDirectoryId).toBe("  ");
    expect(reopen().rows(local)).toHaveLength(3);
    expect(reopen().current(local)?.refreshToken).toBe("still-unidentified");
    expect(store.rotate(local, rotated, tokens("recovered", "fourth"))?.user?.id).toBe("recovered");
    expect(reopen().rows(local).map(row => row.id)).toEqual(["recovered", "", "healthy"]);
    expect(store.find(deploymentAccountKey({ target: local, tokens: anonymous }))?.tokens.refreshToken).toBe("second");
  });

  it("keeps matching user IDs on different deployments separate and never lists tokens", () => {
    const { store, bytes } = setup();
    expect(store.put(cloud, tokens("same", "cloud-secret"))).toBe(true);
    expect(store.put(local, tokens("same", "local-secret"))).toBe(true);
    const rows = store.rows(local);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.active)).toEqual([false, true]);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
    expect(rows.every((row) => row.avatarUrl === "https://cdn.example/avatar.png")).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("secret");
    expect(bytes().toString()).not.toContain("cloud-secret");
    expect(store.current(cloud)?.refreshToken).toBe("cloud-secret");
  });
  it("defaults Cloud to the top and keeps a custom order, names, and icons through refresh and restart", () => {
    const { store, reopen } = setup();
    store.put(local, tokens("same"));
    store.put(cloud, tokens("same"));
    const [cloudRow, localRow] = store.rows(local);
    expect(cloudRow.deployment).toBe("cloud");
    expect(store.updatePresentation(localRow.key, { displayName: "  Studio  ", icon: "🧑🏽‍💻" })).toBe(true);
    expect(store.move(localRow.key, "up")).toBe(true);
    store.put(local, tokens("same", "rotated"));
    store.put(cloud, tokens("same", "cloud-rotated"));
    const restored = reopen().rows(local);
    expect(restored.map((row) => row.key)).toEqual([localRow.key, cloudRow.key]);
    expect(restored[0]).toMatchObject({ displayName: "Studio", icon: "🧑🏽‍💻", active: true });
    expect(restored[1].displayName).toBeUndefined();
    expect(reopen().current(local)?.refreshToken).toBe("rotated");
    store.put(local, tokens("new"), false);
    expect(store.rows(local).map((row) => row.id)).toEqual(["same", "same", "new"]);
    expect(store.updatePresentation(localRow.key, { displayName: "", icon: "" })).toBe(true);
    expect(store.rows(local)[0]).toMatchObject({ displayName: "", icon: "" });
    store.remove(localRow.key);
    store.put(local, tokens("same"));
    expect(store.rows(local).at(-1)?.displayName).toBeUndefined();
  });
  it("persists uploaded PNG icons through refresh and restart and resets to the profile avatar", () => {
    const { store, reopen, bytes } = setup();
    const icon = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB1sAAAAASUVORK5CYII=";
    store.put(local, tokens("one"));
    const key = store.rows(local)[0].key;
    expect(store.updatePresentation(key, { displayName: "Work", icon })).toBe(true);
    store.put(local, tokens("one", "rotated"));
    expect(reopen().rows(local)[0].icon).toBe(icon);
    const before = bytes();
    for (const invalid of ["data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,not-png", "data:image/png;base64,iVBORw0KGgo" + "A".repeat(128 * 1024)]) {
      expect(store.updatePresentation(key, { displayName: "Work", icon: invalid })).toBe(false);
      expect(bytes()).toEqual(before);
    }
    expect(store.updatePresentation(key, { displayName: "Work", icon: "" })).toBe(true);
    expect(reopen().rows(local)[0]).toMatchObject({ icon: "", avatarUrl: "https://cdn.example/avatar.png" });
  });
  it("preserves legacy stores, stable defaults, and credentials on invalid customization", () => {
    const { store, bytes } = setup();
    store.put(local, tokens("one"));
    store.put(local, tokens("two"));
    store.put(cloud, tokens("one"));
    const [cloudRow, first] = store.rows(local);
    store.put(local, tokens("one", "rotated"), false);
    expect(store.rows(local).map((row) => row.id)).toEqual(["one", "one", "two"]);
    const before = bytes();
    for (const input of [{ displayName: "a".repeat(81), icon: "" }, { displayName: "X", icon: "https://example.com" },
      { displayName: "X", icon: "🏡", tokens: {} }, null]) {
      expect(store.updatePresentation(first.key, input)).toBe(false);
    }
    expect(store.updatePresentation("missing", { displayName: "X", icon: "🏡" })).toBe(false);
    expect(store.move("missing", "up")).toBe(false);
    expect(store.move(cloudRow.key, "up")).toBe(false);
    expect(store.move(first.key, "sideways")).toBe(false);
    expect(bytes()).toEqual(before);
    expect(store.current(local)?.user?.id).toBe("two");
  });
  it("reports persistence failure without claiming customization succeeded", () => {
    const { store, bytes } = setup();
    store.put(local, tokens("one"));
    const failing = new DeploymentAccounts({ isAvailable: () => true,
      encryptString: (text) => Buffer.from(text).reverse(), decryptString: (blob) => Buffer.from(blob).reverse().toString() },
      bytes, () => { throw new Error("disk full"); });
    expect(failing.updatePresentation(store.rows(local)[0].key, { displayName: "Studio", icon: "🏡" })).toBe(false);
    expect(store.rows(local)[0].displayName).toBeUndefined();
  });
  it("retains each saved deployment's public runtime configuration", () => {
    const { store } = setup();
    const publicConfig = parseDesktopConfig({
      apiUrl: local.apiUrl, edition: "outpost", docSyncUrl: "wss://sync.example.com",
    })!.publicConfig;
    const target = { ...local, publicConfig };
    expect(store.put(target, tokens("one"))).toBe(true);
    expect(store.find(deploymentAccountKey({ target, tokens: tokens("one") }))?.target.publicConfig).toEqual(publicConfig);
    expect(deploymentKey(target)).toBe(deploymentKey(local));
  });
  it("keeps other accounts through rotation and active-account logout", () => {
    const { store } = setup();
    store.put(cloud, tokens("one"));
    store.put(cloud, tokens("two"));
    store.put(cloud, tokens("two", "rotated"));
    store.put(local, tokens("one"));
    store.remove(deploymentAccountKey({ target: cloud, tokens: tokens("two") }));
    expect(store.current(cloud)).toBeNull();
    expect(store.rows(local)).toHaveLength(2);
    expect(store.current(local)?.user?.id).toBe("one");
  });
  it("stores a refreshed candidate without selecting it before a successful window close", () => {
    const { store } = setup();
    store.put(cloud, tokens("one"));
    store.put(cloud, tokens("two", "rotated"), false);
    expect(store.current(cloud)?.user?.id).toBe("one");
    expect(store.find(deploymentAccountKey({ target: cloud, tokens: tokens("two") }))?.tokens.refreshToken).toBe("rotated");
  });
  it("fails closed without OS encryption or with an invalid endpoint", () => {
    const { store, bytes } = setup(false);
    expect(store.put(cloud, tokens("one"))).toBe(false);
    expect(bytes().length).toBe(0);
    expect(setup().store.put({ ...cloud, apiUrl: "https://user:password@api.example.com" }, tokens("one"))).toBe(false);
  });
  it("includes the API pairing and auth strategy in the deployment identity", () => {
    expect(deploymentKey(local)).not.toBe(deploymentKey({ ...local, apiUrl: "http://localhost:4001" }));
    expect(deploymentKey(local)).not.toBe(deploymentKey({ ...local, auth: "pkce" }));
    expect(deploymentKind(local)).toBe("local");
    expect(deploymentKind({ ...local, appUrl: "http://[::1]:3003" })).toBe("local");
    expect(deploymentKind({ ...local, appUrl: "https://brain.example.com" })).toBe("self-hosted");
  });
  it("serves later reads from memory and does not rewrite an unchanged listing", () => {
    let disk: Buffer = Buffer.alloc(0);
    let decrypts = 0;
    let writes = 0;
    const cipher = {
      isAvailable: () => true,
      encryptString: (text: string) => Buffer.from(text).reverse(),
      decryptString: (blob: Buffer) => { decrypts += 1; return Buffer.from(blob).reverse().toString(); },
    };
    const store = new DeploymentAccounts(cipher, () => disk, (blob) => { writes += 1; disk = blob; });
    expect(store.put(local, tokens("one"), false)).toBe(true);
    const decryptsAfterSave = decrypts;
    const writesAfterSave = writes;
    expect(store.rows(local)).toHaveLength(1);
    expect(store.rows(local)[0].active).toBe(false);
    expect(decrypts).toBe(decryptsAfterSave);
    expect(store.syncListedSessions(local, [{ tokens: tokens("one"), activate: false }])).toBe(false);
    expect(writes).toBe(writesAfterSave);
    expect(decrypts).toBe(decryptsAfterSave);
    expect(store.syncListedSessions(local, [{ tokens: tokens("one", "rotated"), activate: true }])).toBe(true);
    expect(writes).toBe(writesAfterSave + 1);
    expect(store.current(local)?.refreshToken).toBe("rotated");
    expect(store.rows(local)[0].active).toBe(true);
    const writesAfterChange = writes;
    const decryptsAfterChange = decrypts;
    expect(store.syncListedSessions(local, [{ tokens: tokens("one", "rotated"), activate: true }])).toBe(false);
    expect(writes).toBe(writesAfterChange);
    expect(decrypts).toBe(decryptsAfterChange);
    expect(store.put({ ...cloud, apiUrl: "https://user:password@api.example.com" }, tokens("two"))).toBe(false);
    expect(store.rows(local).map((row) => row.id)).toEqual(["one"]);
    expect(writes).toBe(writesAfterChange);
  });
  it("drains pending work and returns a bounded failure while work remains", async () => {
    const operations = new TargetOperations();
    let finish!: () => void;
    const work = operations.run(() => new Promise<void>((resolve) => { finish = resolve; }));
    expect(await operations.idle(5)).toBe(false);
    finish();
    await work;
    expect(await operations.idle()).toBe(true);
    await expect(operations.run(async () => { throw new Error("offline"); })).rejects.toThrow("offline");
    expect(await operations.idle()).toBe(true);
  });
});
