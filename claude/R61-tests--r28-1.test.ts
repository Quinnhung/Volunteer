// R28-1 (2026-12-08): phone width — nothing may make the page wider than the screen (static checks on styles.css;
// the page itself was checked in Chrome at 360–1280 px with long names, titles and URLs).
import { readFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.VFS_ROOT ?? process.cwd();
const css = readFileSync(join(root, "src", "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
let failures = 0;
const check = (n: string, c: boolean, info?: unknown) => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + JSON.stringify(info))); if (!c) failures++; };

const bare = [...css.matchAll(/grid-template-columns:\s*([^;}]*)/g)].map((m) => m[1].trim()).filter((v) => /(^|[\s(,])1fr/.test(v) && !/minmax\([^)]*1fr\)/.test(v.replace(/minmax\(min\([^)]*\)\s*,\s*1fr\)/g, "minmax(x, 1fr)")));
check("no grid column of plain 1fr (a long word would widen it): use minmax(0, 1fr)", bare.length === 0, bare);
const block = css.slice(css.indexOf(".app-main, .tab-panel, .stack"));
const rule = block.slice(0, block.indexOf("}"));
const needed = [".app-main", ".tab-panel", ".stack", ".stack-tight", ".card", ".form-card", ".task-group", ".settings-section", ".board", ".board-pin", ".news-list",
  ".task-shifts", ".roster", ".filter-panel", ".volunteer-schedule", ".dialog", ".landing-card", ".public-news", ".day-rows"];
check("one-column grids get minmax(0, 1fr) and min-width: 0", needed.every((c) => new RegExp("(^|[\\s,])" + c.replace(".", "\\.") + "(,|\\s*\\{)").test(rule)) &&
  rule.includes("grid-template-columns: minmax(0, 1fr)") && rule.includes("min-width: 0"), needed.filter((c) => !rule.includes(c)));
check("long words break inside the app, landing page and dialogs", /\.app-main, \.landing, \.dialog \{ overflow-wrap: anywhere; \}/.test(css));
check("tables scroll inside their own box", /\.table-wrap \{ overflow-x: auto;/.test(css) && /\.table-wrap \{ max-width: 100%; min-width: 0; \}/.test(css));
check("inputs (date inputs too) never wider than their box", /\.input, \.field-inline \.input, \.inline-fields \.input\[type="date"\], \.filter-bar \.input \{ max-width: 100%; min-width: 0; \}/.test(css));
check("page clips sideways overflow with clip, not hidden (sticky menu and save bar keep working)", /\.app, \.landing \{ overflow-x: clip; \}/.test(css) && !/(html|body|\.app|\.app-body|\.app-main)\s*\{[^}]*overflow(-x)?:\s*hidden/.test(css));
check("admin list uses the two-line layout below 960 px", /@media \(max-width: 959px\) \{\s*\.account-row \{ grid-template-columns: minmax\(0, 1fr\) auto; \}/.test(css));
check("roster cards on phones: shrinkable columns (R61: 6)", /\.roster-table tr \{\s*display: grid; grid-template-columns: repeat\(6, minmax\(0, 1fr\)\)/.test(css));
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
