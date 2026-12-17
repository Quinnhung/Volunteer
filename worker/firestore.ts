export type FsValue =
  | { stringValue: string }
  | { integerValue: string }
  | { doubleValue: number }
  | { booleanValue: boolean }
  | { timestampValue: string }
  | { nullValue: null }
  | { mapValue: { fields: Record<string, FsValue> } };

export class FirestoreError extends Error {
  readonly stage: string;
  readonly status: number;
  readonly grpcStatus: string;
  constructor(stage: string, status: number, grpcStatus: string, message: string) {
    super(message);
    this.name = "FirestoreError";
    this.stage = stage;
    this.status = status;
    this.grpcStatus = grpcStatus;
  }
}

export interface FirestoreContext { projectId: string; token: string; }

const API_ROOT = "https://firestore.googleapis.com/v1";
function basePath(projectId: string): string {
  return API_ROOT + "/projects/" + encodeURIComponent(projectId) +
    "/databases/(default)/documents";
}
function documentName(ctx: FirestoreContext, path: string): string {
  return "projects/" + ctx.projectId + "/databases/(default)/documents/" + path;
}
function pathUrl(ctx: FirestoreContext, path: string): string {
  const encoded = path.split("/").map((part) => encodeURIComponent(part)).join("/");
  return basePath(ctx.projectId) + "/" + encoded;
}

export function toFields(
  obj: Record<string, string | number | boolean | Date | null>,
): Record<string, FsValue> {
  const result: Record<string, FsValue> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value instanceof Date) result[key] = { timestampValue: value.toISOString() };
    else if (typeof value === "string") result[key] = { stringValue: value };
    // R13: non-integers (e.g. 1.5 service hours) are stored as doubleValue
    else if (typeof value === "number") result[key] = Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
    else if (typeof value === "boolean") result[key] = { booleanValue: value };
    else if (value === null) result[key] = { nullValue: null };
  }
  return result;
}

export function fromFields(
  fields: Record<string, FsValue> | undefined,
): Record<string, string | number | boolean | null> {
  const result: Record<string, string | number | boolean | null> = {};
  if (!fields) return result;
  for (const [key, value] of Object.entries(fields)) {
    if ("stringValue" in value) result[key] = value.stringValue;
    else if ("integerValue" in value) result[key] = Number(value.integerValue);
    else if ("doubleValue" in value) result[key] = Number(value.doubleValue);
    else if ("booleanValue" in value) result[key] = value.booleanValue;
    else if ("timestampValue" in value) result[key] = value.timestampValue;
    else if ("nullValue" in value) result[key] = null;
  }
  return result;
}

// R36 (D-077): the free plan's daily limits (50,000 reads, 20,000 writes) are reset at midnight Pacific time
// (Taiwan 16:00, or 15:00 while the US is on summer time). When Firestore answers "quota exceeded" (HTTP 429,
// RESOURCE_EXHAUSTED), the count below goes up; index.ts compares it before and after a request and then answers
// 503 DB_QUOTA_EXCEEDED instead of a general error, so the page can say why and until when.
export const QUOTA_TEXT = "今天的資料庫使用量已達免費方案上限，暫時無法讀取資料，約台灣時間下午 3～4 點後恢復。";
let quotaHits = 0;
export function firestoreQuotaHits(): number { return quotaHits; }
function noteFailure(status: number, grpcStatus: string): void {
  if (status === 429 || grpcStatus === "RESOURCE_EXHAUSTED") quotaHits += 1;
}

/** Next midnight in Los Angeles (when the free plan's daily Firestore limits start again). */
export function nextQuotaReset(now: Date): Date {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "numeric", day: "numeric" })
    .formatToParts(now);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const [year, month, day] = [part("year"), part("month"), part("day")];
  const hour = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" });
  // midnight is 07:00 UTC in summer time and 08:00 UTC in winter time
  for (const utcHour of [7, 8]) {
    const candidate = new Date(Date.UTC(year, month - 1, day + 1, utcHour));
    if (Number(hour.format(candidate)) === 0) return candidate;
  }
  return new Date(Date.UTC(year, month - 1, day + 1, 8));
}

async function requestJson(
  ctx: FirestoreContext, stage: string, url: string, init: RequestInit,
): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + ctx.token);
  headers.set("Content-Type", "application/json");
  const response = await fetch(url, { ...init, headers });
  if (!response.ok) {
    let grpcStatus = "";
    let message = "";
    try {
      const body = await response.json() as {
        error?: { status?: unknown; message?: unknown };
      };
      if (typeof body.error?.status === "string") grpcStatus = body.error.status;
      if (typeof body.error?.message === "string") message = body.error.message;
    } catch { /* Response body is intentionally not exposed. */ }
    noteFailure(response.status, grpcStatus);
    throw new FirestoreError(stage, response.status, grpcStatus, message);
  }
  if (response.status === 204) return null;
  return response.json();
}

export async function getDocument(
  ctx: FirestoreContext, path: string,
): Promise<{ exists: boolean; fields: Record<string, FsValue> | undefined; updateTime?: string }> {
  const response = await fetch(pathUrl(ctx, path), {
    method: "GET",
    headers: { Authorization: "Bearer " + ctx.token, "Content-Type": "application/json" },
  });
  if (response.status === 404) return { exists: false, fields: undefined };
  if (!response.ok) {
    let grpcStatus = "";
    let message = "";
    try {
      const body = await response.json() as {
        error?: { status?: unknown; message?: unknown };
      };
      if (typeof body.error?.status === "string") grpcStatus = body.error.status;
      if (typeof body.error?.message === "string") message = body.error.message;
    } catch { /* Response body is intentionally not exposed. */ }
    noteFailure(response.status, grpcStatus);
    throw new FirestoreError("getDocument", response.status, grpcStatus, message);
  }
  const data = await response.json() as { fields?: Record<string, FsValue>; updateTime?: string };
  return { exists: true, fields: data.fields, updateTime: data.updateTime };
}

/** Every document of a collection. R25: follows nextPageToken (pages of 300, at most 20 pages) instead of
 * stopping at the first 100 documents. */
export async function listDocuments(
  ctx: FirestoreContext, collectionPath: string,
): Promise<Array<{ id: string; fields: Record<string, FsValue> | undefined }>> {
  const out: Array<{ id: string; fields: Record<string, FsValue> | undefined }> = [];
  let pageToken = "";
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({ pageSize: "300" });
    if (pageToken) params.set("pageToken", pageToken);
    const response = await requestJson(
      ctx, "listDocuments", pathUrl(ctx, collectionPath) + "?" + params.toString(), { method: "GET" },
    ) as { documents?: Array<{ name?: string; fields?: Record<string, FsValue> }>; nextPageToken?: string };
    for (const doc of response.documents ?? []) out.push({ id: doc.name?.split("/").pop() ?? "", fields: doc.fields });
    pageToken = response.nextPageToken ?? "";
    if (!pageToken) break;
  }
  return out;
}

export async function commit(
  ctx: FirestoreContext, writes: Array<Record<string, unknown>>, transaction?: string,
): Promise<unknown> {
  const body: { writes: Array<Record<string, unknown>>; transaction?: string } = { writes };
  if (transaction) body.transaction = transaction;
  return requestJson(ctx, "commit", basePath(ctx.projectId) + ":commit", {
    method: "POST", body: JSON.stringify(body),
  });
}

export async function batchGetInTransaction(
  ctx: FirestoreContext, paths: string[], transaction?: string,
): Promise<{
  transaction: string;
  docs: Map<string, { exists: boolean; fields: Record<string, FsValue> | undefined; updateTime?: string }>;
}> {
  const body: {
    documents: string[];
    transaction?: string;
    newTransaction?: { readWrite: Record<string, never> };
  } = { documents: paths.map((path) => documentName(ctx, path)) };
  if (transaction) body.transaction = transaction;
  else body.newTransaction = { readWrite: {} };

  const response = await requestJson(
    ctx, "batchGetInTransaction", basePath(ctx.projectId) + ":batchGet", {
      method: "POST", body: JSON.stringify(body),
    },
  ) as Array<{
    found?: { name?: string; fields?: Record<string, FsValue>; updateTime?: string };
    missing?: string;
    transaction?: string;
  }>;

  let transactionId = transaction ?? "";
  // R42: updateTime is passed on, so a transaction can tell whether a document changed since an earlier read
  const docs = new Map<string, { exists: boolean; fields: Record<string, FsValue> | undefined; updateTime?: string }>();
  for (const item of response) {
    if (typeof item.transaction === "string") transactionId = item.transaction;
    const name = item.found?.name ?? item.missing;
    if (!name) continue;
    const marker = name.indexOf("/documents/");
    const path = marker >= 0 ? name.slice(marker + "/documents/".length) : name;
    docs.set(path, { exists: Boolean(item.found), fields: item.found?.fields, updateTime: item.found?.updateTime });
  }
  if (!transactionId) {
    throw new FirestoreError("batchGetInTransaction", 502, "", "Missing transaction ID");
  }
  return { transaction: transactionId, docs };
}

export async function batchGet(
  ctx: FirestoreContext,
  paths: string[],
): Promise<Map<string, { exists: boolean; fields: Record<string, FsValue> | undefined; updateTime?: string }>> {
  const response = await requestJson(
    ctx,
    "batchGet",
    basePath(ctx.projectId) + ":batchGet",
    {
      method: "POST",
      body: JSON.stringify({
        documents: paths.map((path) => documentName(ctx, path)),
      }),
    },
  ) as Array<{
    found?: { name?: string; fields?: Record<string, FsValue>; updateTime?: string };
    missing?: string;
  }>;

  // R32: updateTime is passed on, so a later write can use it as a precondition
  const docs = new Map<string, {
    exists: boolean;
    fields: Record<string, FsValue> | undefined;
    updateTime?: string;
  }>();
  for (const item of response) {
    const name = item.found?.name ?? item.missing;
    if (!name) continue;
    const marker = name.indexOf("/documents/");
    const path = marker >= 0 ? name.slice(marker + "/documents/".length) : name;
    docs.set(path, { exists: Boolean(item.found), fields: item.found?.fields, updateTime: item.found?.updateTime });
  }
  return docs;
}

export async function rollback(ctx: FirestoreContext, transaction: string): Promise<void> {
  await requestJson(ctx, "rollback", basePath(ctx.projectId) + ":rollback", {
    method: "POST", body: JSON.stringify({ transaction }),
  });
}

export type QueryFilter = {
  field: string;
  // R19: "IN" with up to 30 string values (single-field, no composite index needed)
  op: "EQUAL" | "GREATER_THAN_OR_EQUAL" | "LESS_THAN" | "IN";
  /** R52: a boolean for EQUAL (e.g. pinned == true) */
  value: string | Date | string[] | boolean;
};

/** Structured query on one collection (R10). Returns up to `limit` documents. */
export async function runQuery(
  ctx: FirestoreContext,
  collectionId: string,
  options: { filters?: QueryFilter[]; orderBy?: string; limit?: number; select?: string[]; startAfterId?: string } = {},
): Promise<Array<{ id: string; fields: Record<string, FsValue> | undefined }>> {
  const filters = (options.filters ?? []).map((filter) => ({
    fieldFilter: {
      field: { fieldPath: filter.field },
      op: filter.op,
      value: typeof filter.value === "boolean"
        ? { booleanValue: filter.value }
        : filter.value instanceof Date
        ? { timestampValue: filter.value.toISOString() }
        : Array.isArray(filter.value)
          ? { arrayValue: { values: filter.value.map((item) => ({ stringValue: item })) } }
          : { stringValue: filter.value },
    },
  }));
  const structuredQuery: Record<string, unknown> = {
    from: [{ collectionId }],
    limit: options.limit ?? 500,
  };
  if (filters.length === 1) structuredQuery.where = filters[0];
  if (filters.length > 1) structuredQuery.where = { compositeFilter: { op: "AND", filters } };
  // R15: only return the listed fields (smaller responses for long lists)
  if (options.select?.length) structuredQuery.select = { fields: options.select.map((fieldPath) => ({ fieldPath })) };
  if (options.orderBy) structuredQuery.orderBy = [{ field: { fieldPath: options.orderBy }, direction: "ASCENDING" }];
  // R24: page through a whole collection in document-name order (orderBy "__name__"), starting after this ID
  if (options.startAfterId) {
    structuredQuery.startAt = { values: [{ referenceValue: documentName(ctx, collectionId + "/" + options.startAfterId) }], before: false };
  }
  const response = await requestJson(ctx, "runQuery", basePath(ctx.projectId) + ":runQuery", {
    method: "POST", body: JSON.stringify({ structuredQuery }),
  }) as Array<{ document?: { name?: string; fields?: Record<string, FsValue> } }>;
  const result: Array<{ id: string; fields: Record<string, FsValue> | undefined }> = [];
  for (const item of response) {
    const name = item.document?.name;
    if (!name) continue;
    result.push({ id: name.slice(name.lastIndexOf("/") + 1), fields: item.document?.fields });
  }
  return result;
}

/**
 * R37 (D-078): one page of a query ordered by a field (and the document name, so equal values keep a fixed order),
 * starting after the given position. Used by the batched report and system log syncs, which read a little in every
 * request. A single-field index is enough (Firestore orders by the document name after the last field anyway).
 */
export async function runQueryPage(
  ctx: FirestoreContext,
  collectionId: string,
  options: {
    orderBy: string;
    direction?: "ASCENDING" | "DESCENDING";
    filters?: QueryFilter[];
    select?: string[];
    limit: number;
    /** position of the last document of the previous page: its value of `orderBy` (a timestamp; R40: text when
     * `text` is set, e.g. a photo's activity date) and its ID */
    after?: { value: string; id: string; text?: boolean } | null;
  },
): Promise<Array<{ id: string; fields: Record<string, FsValue> | undefined }>> {
  const direction = options.direction ?? "ASCENDING";
  const filters = (options.filters ?? []).map((filter) => ({
    fieldFilter: {
      field: { fieldPath: filter.field },
      op: filter.op,
      value: typeof filter.value === "boolean"
        ? { booleanValue: filter.value }
        : filter.value instanceof Date
        ? { timestampValue: filter.value.toISOString() }
        : Array.isArray(filter.value)
          ? { arrayValue: { values: filter.value.map((item) => ({ stringValue: item })) } }
          : { stringValue: filter.value },
    },
  }));
  const structuredQuery: Record<string, unknown> = {
    from: [{ collectionId }],
    orderBy: [{ field: { fieldPath: options.orderBy }, direction }, { field: { fieldPath: "__name__" }, direction }],
    limit: options.limit,
  };
  if (filters.length === 1) structuredQuery.where = filters[0];
  if (filters.length > 1) structuredQuery.where = { compositeFilter: { op: "AND", filters } };
  if (options.select?.length) structuredQuery.select = { fields: options.select.map((fieldPath) => ({ fieldPath })) };
  if (options.after) {
    structuredQuery.startAt = {
      values: [options.after.text ? { stringValue: options.after.value } : { timestampValue: options.after.value }, { referenceValue: documentName(ctx, collectionId + "/" + options.after.id) }],
      before: false,
    };
  }
  const response = await requestJson(ctx, "runQuery", basePath(ctx.projectId) + ":runQuery", {
    method: "POST", body: JSON.stringify({ structuredQuery }),
  }) as Array<{ document?: { name?: string; fields?: Record<string, FsValue> } }>;
  const result: Array<{ id: string; fields: Record<string, FsValue> | undefined }> = [];
  for (const item of response) {
    const name = item.document?.name;
    if (!name) continue;
    result.push({ id: name.slice(name.lastIndexOf("/") + 1), fields: item.document?.fields });
  }
  return result;
}

