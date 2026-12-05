import type { Env } from "./env";
import { getAccessToken, parseServiceAccount } from "./google-auth";
import type { TokenStore } from "./google-auth";
import { keyHash, kvGetJson, kvPutJson } from "./kv";

/** R23: the access token is kept in Workers KV until about 10 minutes before Google's expiry. */
const KV_EARLY_SECONDS = 600;

function kvTokenStore(env: Env, key: Promise<string>): TokenStore {
  return {
    get: async () => kvGetJson<{ token: string; expiresAt: number }>(env, await key),
    put: async (token, expiresAt) => {
      const ttl = expiresAt - Math.floor(Date.now() / 1000) - KV_EARLY_SECONDS;
      if (ttl >= 60) await kvPutJson(env, await key, { token, expiresAt: expiresAt - KV_EARLY_SECONDS + 300 }, ttl);
    },
  };
}

export async function getFirestoreContext(
  env: Env,
): Promise<{ projectId: string; token: string }> {
  const account = parseServiceAccount(env.GCP_SERVICE_ACCOUNT_JSON);
  // the key changes with the service account or its key, so a replaced key never reuses an old token
  const store = env.VFS_CACHE ? kvTokenStore(env, keyHash(account.clientEmail + "|" + account.privateKeyId).then((hash) => "gtoken:v1:" + hash)) : undefined;
  return { projectId: account.projectId, token: await getAccessToken(account, store) };
}
