/** R23: the part of a Workers KV namespace this Worker uses. */
export interface KVStore {
  get(key: string): Promise<string | null>;
  /** R37: the stored bytes as they are (backup pieces; nothing to decode) */
  get(key: string, type: "arrayBuffer"): Promise<ArrayBuffer | null>;
  put(key: string, value: string | ArrayBuffer | Uint8Array, options?: { expirationTtl?: number }): Promise<void>;
  /** R36 (optional so older test stand-ins still fit) */
  delete?(key: string): Promise<void>;
}

export interface Env {
  /** R23: cache for access tokens and public data (wrangler.jsonc kv_namespaces). Optional: without it the Worker reads Firestore. */
  VFS_CACHE?: KVStore;
  LINE_LOGIN_CHANNEL_ID?: string;
  LINE_LOGIN_CHANNEL_SECRET?: string;
  LINE_LOGIN_CALLBACK_URL?: string;
  LINE_OAUTH_STATE_SECRET?: string;
  GCP_SERVICE_ACCOUNT_JSON?: string;
  SESSION_HASH_SECRET?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  GOOGLE_OAUTH_CALLBACK_URL?: string;
  DRIVE_TOKEN_ENCRYPTION_KEY?: string;
  DRIVE_OWNER_EMAIL?: string;
  /** R26: LINE Official Account (Messaging API channel in the same provider as LINE Login). Both Secret. Optional: without them the bot is off. */
  LINE_MESSAGING_CHANNEL_SECRET?: string;
  LINE_MESSAGING_ACCESS_TOKEN?: string;
  /** R50: the watermark Apps Script Web App (…/exec, Text) and its secret (Secret). Optional: without them 照片加浮水印 is off. */
  GAS_WATERMARK_URL?: string;
  GAS_WATERMARK_WEBHOOK_TOKEN?: string;
}
