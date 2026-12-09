// Service account key parsing, the Google access token (JWT, cache); R33: the Phase 0 /api/dev/* endpoints and
// /api/auth/line/diagnostics are gone (404 even with the old switch and token).
import "./quiet-logs";
import worker from "../worker/index";
import { parseServiceAccount, getAccessToken } from "../worker/google-auth";
import { generateKeyPairSync, createVerify } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const SA = JSON.stringify({ type: "service_account", project_id: "example-project",
  private_key_id: "kid123", private_key: pem,
  client_email: "test-worker@example-project.iam.gserviceaccount.com" });
const TOKEN = "a".repeat(40);
const b64u = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

let fetchCount = 0, tokenFetches = 0, abortRate = 0;
const store = new Map<string, { fields: any; v: number }>();
const txs = new Map<string, Map<string, number>>();
let txSeq = 0;
const PREFIX = "projects/example-project/databases/(default)/documents/";
const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const err = (status: number, s: string) => res(status, { error: { status: s, message: s } });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

(globalThis as any).fetch = async (input: any, init: any = {}) => {
  fetchCount++;
  const url = String(input);
  await sleep(Math.random() * 15);
  if (url === "https://oauth2.googleapis.com/token") {
    tokenFetches++;
    const assertion = new URLSearchParams(String(init.body)).get("assertion")!;
    const [h, c, s] = assertion.split(".");
    const header = JSON.parse(b64u(h).toString()), claims = JSON.parse(b64u(c).toString());
    const v = createVerify("RSA-SHA256"); v.update(h + "." + c);
    const ok = v.verify(publicKey, b64u(s)) && header.alg === "RS256" && header.kid === "kid123"
      && claims.iss === "test-worker@example-project.iam.gserviceaccount.com"
      && claims.scope === "https://www.googleapis.com/auth/datastore"
      && claims.aud === "https://oauth2.googleapis.com/token" && claims.exp - claims.iat === 3600;
    if (!ok) throw new Error("JWT VERIFY FAILED " + JSON.stringify({ header, claims }));
    return res(200, { access_token: "tok", expires_in: 3599 });
  }
  if (init.headers && new Headers(init.headers).get("Authorization") !== "Bearer tok") return err(401, "UNAUTHENTICATED");
  const base = "https://firestore.googleapis.com/v1/projects/example-project/databases/(default)/documents";
  const body = init.body ? JSON.parse(init.body) : {};
  if (url === base + ":batchGet") {
    let tx = body.transaction;
    if (!tx) { tx = "tx" + (++txSeq); txs.set(tx, new Map()); }
    const reads = txs.get(tx)!;
    return res(200, body.documents.map((name: string, i: number) => {
      const p = name.slice(PREFIX.length); const d = store.get(p);
      reads.set(p, d ? d.v : -1);
      const item: any = d ? { found: { name, fields: d.fields } } : { missing: name };
      if (i === 0) item.transaction = tx;
      return item;
    }));
  }
  if (url === base + ":rollback") { txs.delete(body.transaction); return res(200, {}); }
  if (url === base + ":commit") {
    if (body.transaction) {
      const reads = txs.get(body.transaction);
      if (!reads) return err(409, "ABORTED");
      txs.delete(body.transaction);
      for (const [p, v] of reads) if ((store.get(p)?.v ?? -1) !== v) return err(409, "ABORTED");
      if (Math.random() < abortRate) return err(409, "ABORTED");
    }
    for (const w of body.writes) {
      if (w.delete) { store.delete(w.delete.slice(PREFIX.length)); continue; }
      const p = w.update.name.slice(PREFIX.length);
      if (w.currentDocument?.exists === false && store.has(p)) return err(400, "FAILED_PRECONDITION");
    }
    for (const w of body.writes) {
      if (w.delete) continue;
      const p = w.update.name.slice(PREFIX.length); const cur = store.get(p);
      const fields = w.updateMask ? { ...(cur?.fields ?? {}), ...w.update.fields } : w.update.fields;
      store.set(p, { fields, v: (cur?.v ?? 0) + 1 });
    }
    return res(200, { writeResults: [] });
  }
  if (url.startsWith(base + "/")) {
    const rest = decodeURIComponent(url.slice(base.length + 1).split("?")[0]);
    const segs = rest.split("/");
    if (segs.length % 2 === 0) { const d = store.get(rest); return d ? res(200, { name: PREFIX + rest, fields: d.fields, updateTime: "t" }) : err(404, "NOT_FOUND"); }
    const docs = [...store.entries()].filter(([p]) => p.startsWith(rest + "/") && p.split("/").length === segs.length + 1)
      .map(([p, d]) => ({ name: PREFIX + p, fields: d.fields }));
    return res(200, docs.length ? { documents: docs } : {});
  }
  return err(500, "UNMOCKED " + url);
};

const env: any = { GCP_SERVICE_ACCOUNT_JSON: SA, DEV_ENDPOINTS_ENABLED: "true", DEV_API_TOKEN: TOKEN };
const call = async (method: string, path: string, e = env, auth = "Bearer " + TOKEN, body?: string) => {
  fetchCount = 0;
  const r = await worker.fetch(new Request("https://x.test" + path, { method, headers: { Authorization: auth }, body }), e);
  return { status: r.status, body: await r.json().catch(() => null), subrequests: fetchCount };
};
let failures = 0;
const check = (name: string, cond: boolean, info?: unknown) => { console.log((cond ? "PASS " : "FAIL ") + name + (cond ? "" : " " + JSON.stringify(info))); if (!cond) failures++; };

// 1. parseServiceAccount
for (const bad of [undefined, "", "{", JSON.stringify({ type: "x" }), SA.replace("iam.gserviceaccount.com", "gmail.com")]) {
  let msg = ""; try { parseServiceAccount(bad); } catch (e: any) { msg = e.message; }
  check("parse rejects invalid input", msg === "SERVICE_ACCOUNT_INVALID", msg);
}
// 2. token: JWT verifies + concurrent dedupe + cache
fetchCount = 0; tokenFetches = 0;
const sa = parseServiceAccount(SA);
const toks = await Promise.all([getAccessToken(sa), getAccessToken(sa), getAccessToken(sa)]);
await getAccessToken(sa);
check("JWT signature/claims valid and 1 token fetch for 4 calls", toks.every(t => t === "tok") && tokenFetches === 1, { tokenFetches });

// 3. R33 (D-074): the Phase 0 test endpoints are gone. Even with the old switch on and the right token, every
//    /api/dev/* path (health, race, delete, bootstrap) is a plain 404 and touches nothing.
const before = JSON.stringify([...store.entries()]);
for (const [method, path, body] of [
  ["GET", "/api/dev/firestore/health", undefined],
  ["POST", "/api/dev/firestore/race", JSON.stringify({ capacity: 2, attempts: 5 })],
  ["DELETE", "/api/dev/firestore/race/abc", undefined],
  ["POST", "/api/dev/bootstrap-super-admin", undefined],
] as const) {
  const r = await call(method, path, env, "Bearer " + TOKEN, body);
  check(`R33 ${method} ${path} -> 404 NOT_FOUND (switch on, valid token)`, r.status === 404 && r.body?.error === "NOT_FOUND" && r.subrequests === 0, r);
}
check("R33 /api/dev/* wrote nothing to Firestore", JSON.stringify([...store.entries()]) === before);
// the LINE setup check endpoint (booleans only) was removed with them
check("R33 /api/auth/line/diagnostics -> 404", (await call("GET", "/api/auth/line/diagnostics")).status === 404);
check("health route unaffected", (await call("GET", "/api/health")).body?.status === "ok");
const source = (await import("node:fs")).readFileSync((await import("node:path")).join(process.cwd(), "worker", "index.ts"), "utf8");
check("R33 index.ts no longer reads DEV_ENDPOINTS_ENABLED / DEV_API_TOKEN or imports dev-poc", !/DEV_ENDPOINTS_ENABLED|DEV_API_TOKEN|dev-poc/.test(source));
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
