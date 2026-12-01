// The repo's own lint: patterns that must live in one place only. Run by the pre-commit hook and by
// `npm run check`. Each rule names the one file:line allowed to hold the pattern and what to use instead.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const RULES = [
  {
    pattern: /Error invoking remote method/,
    files: ["renderer/app.js"],
    allowed: (line) => line.startsWith("const ipcMessage =") || line.startsWith("//"),
    fix: "use ipcMessage(e) (renderer/app.js) to show an error from main.js",
  },
  // A cancel is made and recognised in one place on each side of IPC (ticket 33).
  {
    pattern: /Error\(\s*["'`]Cancelad[oa]/,
    files: ["main.js", "preload.js", ...fs.readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".js")).map((f) => `src/${f}`)],
    allowed: (line) => line.startsWith("//"),
    fix: "throw jobs.canceled() (src/jobs.js) for a cancel",
  },
  {
    // Any test of a text against it, by method, comparison or regex; showing the word is fine.
    pattern: /(includes|indexOf|startsWith|endsWith|match|===?)\s*\(?\s*["'`]Cancelad[oa]|\/Cancelad[oa]\//,
    files: fs.readdirSync(path.join(ROOT, "renderer")).filter((f) => f.endsWith(".js")).map((f) => `renderer/${f}`),
    allowed: (line) => line.startsWith("const isCanceled =") || line.startsWith("//"),
    fix: "use isCanceled(e) (renderer/app.js) to tell a cancel from an error",
  },
];

let failed = 0;
for (const rule of RULES) {
  for (const file of rule.files) {
    fs.readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/).forEach((line, i) => {
      if (!rule.pattern.test(line) || rule.allowed(line.trim())) return;
      failed++;
      console.log(`${file}:${i + 1}: ${rule.fix}`);
    });
  }
}
if (failed) process.exit(1);
