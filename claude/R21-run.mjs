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
    const run = spawnSync(process.execPath, [outfile], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, VFS_ROOT: join(here, "..") },
    });
    const output = (run.stdout ?? "") + (run.stderr ?? "");
    const lines = output.split("\n");
    const passed = lines.filter(line => line.startsWith("PASS ")).length;
    const failed = lines.filter(line => line.startsWith("FAIL "));
    const finished = output.trimEnd().endsWith("ALL CHECKS PASSED");
    totalPassed += passed;
    if (run.status === 0 && failed.length === 0 && finished) {
      console.log(`ok    ${name.padEnd(13)} ${passed} checks`);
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
