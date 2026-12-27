// Runs the simulation tests in this folder.
//
//   npm test                      all suites
//   npm test -- r20 scheduling    only the named suites (file name without .test.ts)
//
// Each tests/<name>.test.ts is bundled with esbuild (the Worker code it imports and its mocks of
// Firestore, LINE and Google) into a temporary folder and run with Node. No network, no Cloudflare
// or Google account and no secrets are needed: the keys in the tests are generated on each run.
// A suite passes when it prints only PASS lines and ends with "ALL CHECKS PASSED".
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const wanted = process.argv.slice(2);
const suites = readdirSync(here)
  .filter(file => file.endsWith(".test.ts"))
  .map(file => file.slice(0, -".test.ts".length))
  .filter(name => wanted.length === 0 || wanted.includes(name))
  .sort();

const unknown = wanted.filter(name => !suites.includes(name));
if (unknown.length > 0) {
  console.error("No such test suite: " + unknown.join(", "));
  process.exit(1);
}

// R40: since R39 the shifts of one task must start in one year (D-080). These suites build tasks with shifts from now to
// a few weeks ahead (R41: r41 marks attendance a few hours back and adds shifts a few days ahead, both in this year;
// R43: r43 marks attendance a few hours back and moves a shift one day back),
// so from mid-December to 2 January (Taiwan time) they run as of 40 days earlier (tests/clock-shift.mjs);
// the year boundary itself is tested in r39 and r40.
const YEAR_END_SUITES = new Set(["scheduling", "r20", "r23", "r25", "r41", "r43", "r57"]);
const taipei = new Date(Date.now() + 8 * 3600_000);
const nearYearEnd = (taipei.getUTCMonth() === 11 && taipei.getUTCDate() >= 15) || (taipei.getUTCMonth() === 0 && taipei.getUTCDate() <= 2);
const CLOCK_SHIFT_MS = nearYearEnd ? -40 * 86400_000 : 0;
// R62: r26 puts a shift on this week's Sunday 15:00–16:00 and expects it in 我的班表, so on a Sunday from 15:00 (Taiwan
// time) it runs as of one day earlier (before, two of its checks failed on Sunday evenings).
const sundayEvening = taipei.getUTCDay() === 0 && taipei.getUTCHours() >= 15;
const shiftOf = (name) => (YEAR_END_SUITES.has(name) ? CLOCK_SHIFT_MS : name === "r26" && sundayEvening ? -86400_000 : 0);
const clockFile = join(here, "clock-shift.mjs");

const outDir = mkdtempSync(join(tmpdir(), "vfs-tests-"));
let totalPassed = 0;
let badSuites = 0;
try {
  for (const name of suites) {
    const outfile = join(outDir, name + ".mjs");
    await build({
      entryPoints: [join(here, name + ".test.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      jsx: "automatic",
      outfile,
      logLevel: "error",
    });
    const shiftMs = shiftOf(name);
    const shifted = shiftMs !== 0;
    const run = spawnSync(process.execPath, [...(shifted ? ["--import", clockFile] : []), outfile], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, VFS_ROOT: join(here, ".."), ...(shifted ? { VFS_TEST_CLOCK_SHIFT_MS: String(shiftMs) } : {}) },
    });
    const output = (run.stdout ?? "") + (run.stderr ?? "");
    const lines = output.split("\n");
    const passed = lines.filter(line => line.startsWith("PASS ")).length;
    const failed = lines.filter(line => line.startsWith("FAIL "));
    const finished = output.trimEnd().endsWith("ALL CHECKS PASSED");
    totalPassed += passed;
    if (run.status === 0 && failed.length === 0 && finished) {
      console.log(`ok    ${name.padEnd(13)} ${passed} checks` + (shifted ? (shiftMs === -86400_000 ? "（週日晚上：時鐘提前 1 天）" : "（年底：時鐘提前 40 天）") : ""));
    } else {
      badSuites++;
      console.log(`FAIL  ${name.padEnd(13)} ${passed} passed, ${failed.length} failed${finished ? "" : ", did not finish"}`);
      for (const line of failed) console.log("      " + line);
      if (!finished) console.log(output.split("\n").slice(-15).map(line => "      " + line).join("\n"));
    }
  }
} finally {
  rmSync(outDir, { recursive: true, force: true });
}

console.log(`\n${suites.length} suites, ${totalPassed} checks passed` + (badSuites ? `, ${badSuites} suite(s) failed` : ""));
process.exit(badSuites ? 1 : 0);
