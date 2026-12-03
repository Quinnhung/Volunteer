import worker from "../quinnhung/volunteer/worker/index";
import { parseServiceAccount, getAccessToken } from "../quinnhung/volunteer/worker/google-auth";
import { generateKeyPairSync, createVerify } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const SA = JSON.stringify({ type: "service_account", project_id: "volunteer-flow-sync",
  private_key_id: "kid123", private_key: pem,
  client_email: "vfs-worker@volunteer-flow-sync.iam.gserviceaccount.com" });
const TOKEN = "a".repeat(40);
const b64u = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

let fetchCount = 0, tokenFetches = 0, abortRate = 0;
const store = new Map<string, { fields: any; v: number }>();
const txs = new Map<string, Map<string, number>>();
let txSeq = 0;
const PREFIX = "projects/volunteer-flow-sync/databases/(default)/documents/";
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
      && claims.iss === "vfs-worker@volunteer-flow-sync.iam.gserviceaccount.com"
      && claims.scope === "https://www.googleapis.com/auth/datastore"
      && claims.aud === "https://oauth2.googleapis.com/token" && claims.exp - claims.iat === 3600;
    if (!ok) throw new Error("JWT VERIFY FAILED " + JSON.stringify({ header, claims }));
    return res(200, { access_token: "tok", expires_in: 3599 });
  }
  if (init.headers && new Headers(init.headers).get("Authorization") !== "Bearer tok") return err(401, "UNAUTHENTICATED");
  const base = "https://firestore.googleapis.com/v1/projects/volunteer-flow-sync/databases/(default)/documents";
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

// 3. gate
check("disabled -> 404", (await call("GET", "/api/dev/firestore/health", { ...env, DEV_ENDPOINTS_ENABLED: "false" })).status === 404);
check("wrong token -> 404", (await call("GET", "/api/dev/firestore/health", env, "Bearer " + "b".repeat(40))).status === 404);
check("short token config -> 404", (await call("GET", "/api/dev/firestore/health", { ...env, DEV_API_TOKEN: "short" }, "Bearer short")).status === 404);
check("no SA -> 500 SERVICE_ACCOUNT_INVALID", (await call("GET", "/api/dev/firestore/health", { ...env, GCP_SERVICE_ACCOUNT_JSON: undefined })).body?.error === "SERVICE_ACCOUNT_INVALID");
check("LINE health route unaffected", (await call("GET", "/api/health")).body?.status === "ok");

// 4. health
const h = await call("GET", "/api/dev/firestore/health");
check("health ok", h.status === 200 && h.body.ok === true && h.body.readBackAt === h.body.wroteAt, h.body);

// 5. race under various settings, incl. injected aborts
let maxSub = 0;
for (const [rate, runs] of [[0, 20], [0.3, 20], [0.6, 20]] as const) {
  abortRate = rate;
  let passes = 0, errs = 0;
  for (let i = 0; i < runs; i++) {
    const cap = 1 + (i % 3), att = Math.max(cap + 1, 5);
    const r = await call("POST", "/api/dev/firestore/race", env, "Bearer " + TOKEN, JSON.stringify({ capacity: cap, attempts: att }));
    maxSub = Math.max(maxSub, r.subrequests);
    const b = r.body;
    // invariants must hold even when retries are exhausted
    const regs = b.results.filter((x: any) => x.outcome === "registered").length;
    if (!(b.checks.countMatchesDocs && b.checks.noDoubleRegistration && b.final.registeredCount <= cap && regs <= cap)) { check("invariant", false, b); }
    if (b.pass) passes++; if (b.results.some((x: any) => x.outcome === "error")) errs++;
  }
  console.log(`abortRate=${rate}: pass ${passes}/${runs}, runs with error outcome ${errs}`);
  if (rate === 0) check("race passes without injected aborts", passes === runs);
}
check("max subrequests per race request <= 50", maxSub <= 50, { maxSub });
console.log("max subrequests observed:", maxSub);
abortRate = 0;

// 6. input validation + delete
for (const bad of ['{"capacity":4}', '{"capacity":2,"attempts":6}', '{"capacity":2,"attempts":2}', '[1]', '{bad']) {
  check("race rejects " + bad, (await call("POST", "/api/dev/firestore/race", env, "Bearer " + TOKEN, bad)).status === 400);
}
const r = await call("POST", "/api/dev/firestore/race", env, "Bearer " + TOKEN, "");
const d = await call("DELETE", "/api/dev/firestore/race/" + r.body.shiftId);
check("delete removes shift + registrations", d.body?.deleted === 3 && ![...store.keys()].some(k => k.includes(r.body.shiftId)), d.body);
check("second delete reports 0", (await call("DELETE", "/api/dev/firestore/race/" + r.body.shiftId)).body?.deleted === 0);
check("delete rejects bad id", (await call("DELETE", "/api/dev/firestore/race/..%2Fx")).status === 400);

// 7. R05: bootstrap route gone even with a valid dev token
check("R05 bootstrap route -> 404 with valid token", (await call("POST", "/api/dev/bootstrap-super-admin")).status === 404);
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
