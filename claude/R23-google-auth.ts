export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  privateKeyId: string;
}

const encoder = new TextEncoder();
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_SCOPE = "https://www.googleapis.com/auth/datastore";

let cachedAccessToken: string | null = null;
let cachedTokenExpiresAt = 0;
let tokenPromise: Promise<string> | null = null;

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function encodeJson(value: unknown): string {
  return base64UrlEncode(encoder.encode(JSON.stringify(value)));
}

export function parseServiceAccount(raw: string | undefined): ServiceAccount {
  if (!raw) throw new Error("SERVICE_ACCOUNT_INVALID");
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.type !== "service_account" ||
      typeof parsed.project_id !== "string" || !parsed.project_id ||
      typeof parsed.client_email !== "string" ||
      !parsed.client_email.endsWith(".iam.gserviceaccount.com") ||
      typeof parsed.private_key !== "string" || !parsed.private_key ||
      typeof parsed.private_key_id !== "string" || !parsed.private_key_id
    ) throw new Error("SERVICE_ACCOUNT_INVALID");
    return {
      projectId: parsed.project_id,
      clientEmail: parsed.client_email,
      privateKey: parsed.private_key,
      privateKeyId: parsed.private_key_id,
    };
  } catch {
    throw new Error("SERVICE_ACCOUNT_INVALID");
  }
}

async function exchangeAccessToken(sa: ServiceAccount): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const header = encodeJson({ alg: "RS256", typ: "JWT", kid: sa.privateKeyId });
  const claims = encodeJson({
    iss: sa.clientEmail,
    scope: TOKEN_SCOPE,
    aud: TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + 3600,
  });
  const signingInput = header + "." + claims;
  const pem = sa.privateKey
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  let der: Uint8Array;
  try {
    const binary = atob(pem);
    der = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new Error("TOKEN_EXCHANGE_FAILED:0");
  }

  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(der).buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(signingInput),
  );
  const assertion = signingInput + "." + base64UrlEncode(new Uint8Array(signature));
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
  } catch {
    throw new Error("TOKEN_EXCHANGE_FAILED:0");
  }
  if (!response.ok) throw new Error("TOKEN_EXCHANGE_FAILED:" + response.status);

  const data = await response.json() as { access_token?: unknown; expires_in?: unknown };
  if (typeof data.access_token !== "string" ||
      typeof data.expires_in !== "number" || data.expires_in <= 0) {
    throw new Error("TOKEN_EXCHANGE_FAILED:" + response.status);
  }
  cachedAccessToken = data.access_token;
  cachedTokenExpiresAt = Math.floor(Date.now() / 1000) + data.expires_in;
  return data.access_token;
}

/**
 * R23: a second place to keep the token between Worker instances (Workers KV). Must never throw: a failed get counts
 * as "nothing stored", a failed put is ignored.
 */
export interface TokenStore {
  get(): Promise<{ token: string; expiresAt: number } | null>;
  put(token: string, expiresAt: number): Promise<void>;
}

/** Used while more than 5 minutes are left (memory and store alike). */
const MIN_LEFT_SECONDS = 300;

export async function getAccessToken(sa: ServiceAccount, store?: TokenStore): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && cachedTokenExpiresAt - now > MIN_LEFT_SECONDS) return cachedAccessToken;
  if (tokenPromise) return tokenPromise;
  tokenPromise = (async () => {
    // R23: memory -> KV -> Google
    const stored = store ? await store.get() : null;
    if (stored && typeof stored.token === "string" && typeof stored.expiresAt === "number" &&
        stored.expiresAt - Math.floor(Date.now() / 1000) > MIN_LEFT_SECONDS) {
      cachedAccessToken = stored.token;
      cachedTokenExpiresAt = stored.expiresAt;
      return stored.token;
    }
    const token = await exchangeAccessToken(sa);
    if (store) await store.put(token, cachedTokenExpiresAt);
    return token;
  })();
  try {
    return await tokenPromise;
  } finally {
    tokenPromise = null;
  }
}

/** Test hook: forget the token kept in memory. */
export function clearAccessTokenMemory(): void {
  cachedAccessToken = null;
  cachedTokenExpiresAt = 0;
}
