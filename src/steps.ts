import { postJson } from "./scheduleFormat";

// R37 (D-078): the backup and the two spreadsheet syncs are done in small steps, so no request reads the whole
// database (the free plan allows 10 ms of CPU per request). The page starts the job and keeps asking for the next
// step until the answer says done. Codes that only mean "not this moment" are asked again after a short wait.

const RETRY_CODES = new Set(["BUSY_TRY_AGAIN", "BACKUP_TEMP_MISSING", "ARCHIVE_TEMP_MISSING"]);
export const RETRY_LIMIT = 3;
export const MAX_STEPS = 400;

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** One request, asked again (up to RETRY_LIMIT times) when the answer is a "try again shortly" code. */
export async function postWithRetry(path: string, csrfToken: string, body: unknown, pauseMs = 2000): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await postJson(path, csrfToken, body);
    } catch (caught) {
      const code = caught instanceof Error ? caught.message : "";
      if (!RETRY_CODES.has(code) || attempt >= RETRY_LIMIT) throw caught;
      await wait(pauseMs);
    }
  }
}

/** Asks for steps of `job` until one says done; returns that last answer. */
export async function runSteps(stepPath: string, csrfToken: string, job: string, onStep: (answer: Record<string, unknown>) => void,
  stopWhen: (answer: Record<string, unknown>) => boolean = answer => answer.done === true): Promise<Record<string, unknown>> {
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const answer = await postWithRetry(stepPath, csrfToken, { job });
    onStep(answer);
    if (stopWhen(answer)) return answer;
  }
  throw new Error("TOO_MANY_STEPS");
}
