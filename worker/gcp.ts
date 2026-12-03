import type { Env } from "./env";
import { getAccessToken, parseServiceAccount } from "./google-auth";

export async function getFirestoreContext(
  env: Env,
): Promise<{ projectId: string; token: string }> {
  const account = parseServiceAccount(env.GCP_SERVICE_ACCOUNT_JSON);
  return { projectId: account.projectId, token: await getAccessToken(account) };
}
