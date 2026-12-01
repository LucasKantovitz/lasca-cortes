// Checks Lasca end to end, with no one at the keyboard: opens the app in test windows and runs every
// flow the ticket comments describe, then prints passed / failed / skipped per flow and exits with an
// error if any failed.
//   npm run check:app                       all flows except the network download
//   npm run check:app -- rosto duas         only these flows
//   npm run check:app -- --download <url>   also the download flow (internet, third-party site)
//   npm run check:app -- --keep             keep the test folder (videos, screenshots, exports)
// Everything the run writes goes to one folder inside the app's cache/, deleted at the end: test
// videos, each flow's preferences, caches and Chromium profile, and the TEMP of every process it
// starts. The user's data/settings.json (preferences and the encrypted API key) is never used by the
// test windows; it is still backed up first and checked (and restored if needed) at the end. The AI
// only ever talks to scripts/mock-anthropic.js.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SETTINGS = path.join(ROOT, "data", "settings.json");
const BACKUP = path.join(ROOT, "data", "settings.check-app-backup.json");
const ABSENT = "__nao_existia__";
const FLOW_TIMEOUT = 20 * 60_000;

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const dlAt = args.indexOf("--download");
const downloadUrl = dlAt >= 0 ? args[dlAt + 1] : null;
if (dlAt >= 0 && !downloadUrl) { console.error("Use: --download <url>"); process.exit(2); }
const only = args.filter((a, i) => !a.startsWith("--") && (dlAt < 0 || i !== dlAt + 1));

const RUN_DIR = path.join(process.env.LASCA_TEST_DIR || path.join(ROOT, "cache"), `check-app-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const TEMP = path.join(RUN_DIR, "temp");
fs.mkdirSync(TEMP, { recursive: true });
// This process and everything it starts (FFmpeg, PowerShell, Electron) keep temp files and the face
// cache inside the run folder; set before src/ modules are loaded by the flows.
Object.assign(process.env, { TEMP, TMP: TEMP, LASCA_CACHE_DIR: path.join(RUN_DIR, "cache-checagem") });
for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete process.env[k];

// The output also goes to cache/check-app-ultimo.log as it happens, so another session (or the user)
// can follow a run started in the background, and see where it stopped.
// Started once this run holds the lock, so a refused second run leaves the first one's log alone.
const LOG = path.join(ROOT, "cache", "check-app-ultimo.log");
function teeToLog() {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.writeFileSync(LOG, "", "utf8");
  for (const k of ["log", "error"]) {
    const original = console[k];
    console[k] = (...parts) => {
      original(...parts);
      try { fs.appendFileSync(LOG, parts.join(" ") + "\n", "utf8"); } catch { /* the log is a convenience */ }
    };
  }
}

const { launch, sleep, portInUse, PORT } = require("./lib/devtools");
const { orphanTools, describe, kill, whoHolds } = require("./lib/processes");
const { fixtures } = require("./lib/fixtures");
const { startMock } = require("./mock-anthropic");

const FLOWS = ["ui-check", "settings-check", "ai-key-check", "ai-pick-check", "ai-post-check", "face-check", "pair-check", "srt-preview-check", "incremental-check", "project-check", "rating-check", "part-check", "trecho-check", "overwrite-check", "caption-fix-check", "speaker-check", "word-caption-check", "hook-check", "local-hook-check", "transcribe-check", "only-transcribe-check", "no-whisper-check", "download-errors-check", "buttons-check", "close-while-busy-check", "visual-check"]
  .map((f) => require(`./${f}`));
const download = require("./download-check");

// ---------- The user's settings ----------

const hash = (file) => (fs.existsSync(file) ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : ABSENT);
function restoreBackup() {
  const saved = fs.readFileSync(BACKUP, "utf8");
  if (saved === ABSENT) fs.rmSync(SETTINGS, { force: true });
  else fs.writeFileSync(SETTINGS, saved);
  fs.rmSync(BACKUP);
}
// One run at a time: two runs would share the debugging port and the backup.
const LOCK = path.join(ROOT, "data", "check-app.lock");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const holder = Number((() => { try { return fs.readFileSync(LOCK, "utf8"); } catch { return 0; } })());
if (holder && holder !== process.pid && alive(holder)) {
  console.error(`Outra verificação já está rodando (processo ${holder}).`);
  fs.rmSync(RUN_DIR, { recursive: true, force: true });
  process.exit(2);
}
fs.mkdirSync(path.dirname(LOCK), { recursive: true });
fs.writeFileSync(LOCK, String(process.pid));
teeToLog();
// A backup left by an interrupted run is the user's real file: put it back before anything else.
if (fs.existsSync(BACKUP)) { restoreBackup(); console.log("Preferências restauradas de uma execução interrompida."); }
fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
fs.writeFileSync(BACKUP, fs.existsSync(SETTINGS) ? fs.readFileSync(SETTINGS) : ABSENT);
const before = hash(SETTINGS);

// ---------- Leftovers ----------

const list = (dir) => { try { return new Set(fs.readdirSync(dir)); } catch { return new Set(); } };
const systemTemp = os.tmpdir() === TEMP ? null : os.tmpdir();
const cacheBefore = list(path.join(ROOT, "cache"));
const dataBefore = list(path.join(ROOT, "data"));

// The app's code as the run starts: every test window loads it again, so a file changed mid-run leaves
// the later flows checking other code than the earlier ones.
function appCode() {
  const files = new Map();
  const walk = (rel) => {
    const abs = path.join(ROOT, rel);
    if (fs.statSync(abs).isDirectory()) for (const f of fs.readdirSync(abs)) walk(path.join(rel, f));
    else files.set(rel.split(path.sep).join("/"), crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex"));
  };
  for (const rel of ["main.js", "preload.js", "package.json", "src", "renderer"]) if (fs.existsSync(path.join(ROOT, rel))) walk(rel);
  return files;
}
const codeBefore = appCode();

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const a of open) try { a.kill(); } catch { /* gone */ }
  if (hash(SETTINGS) !== before) restoreBackup();
  else fs.rmSync(BACKUP, { force: true });
  fs.rmSync(LOCK, { force: true });
  if (!keep) fs.rmSync(RUN_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.on("SIGINT", () => { cleanup(); process.exit(130); });
process.on("exit", cleanup);

// ---------- Flows ----------

const open = new Set();
const fmt = (s) => `${s.toFixed(0)} s`;

async function runFlow(flow, { mock, videos }) {
  const dir = path.join(RUN_DIR, flow.name);
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const apps = [];
  const notes = [];
  const fx = {};
  for (const name of flow.fixtures) {
    const f = await videos.get(name);
    if (f.skip) return { status: "pulado", reason: f.skip };
    fx[name] = f;
  }
  mock.mode = "ok";
  mock.requests.length = 0;
  // No test window opens Windows' folder window: main.js asks this folder instead (LASCA_FOLDER_DIALOG).
  const dialogDir = path.join(dir, "janela-de-pasta");
  const t = {
    videos: RUN_DIR + path.sep + "videos",
    settingsFile: path.join(dataDir, "settings.json"),
    mock,
    downloadUrl,
    cutAt: fx.rosto?.cutAt,
    fixture: (name) => fx[name].file,
    file: (name) => path.join(dir, name),
    sleep,
    note: (...parts) => { const line = parts.join(" "); notes.push(line); console.log(`    ${line}`); },
    // The folder window: answer(folder) picks it from now on, answer(null) cancels; asked() is every
    // question so far ({ title, defaultPath }).
    folders: {
      answer: (folder) => { fs.mkdirSync(dialogDir, { recursive: true }); fs.writeFileSync(path.join(dialogDir, "resposta.txt"), folder ?? "", "utf8"); },
      asked: () => { try { return fs.readFileSync(path.join(dialogDir, "perguntas.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } },
    },
    // A test window with this flow's own preferences, caches and profile; the AI goes to the mock.
    launch: async (env = {}) => {
      const app = await launch({ env: {
        LASCA_DATA_DIR: dataDir, LASCA_CACHE_DIR: path.join(dir, "cache"), LASCA_USER_DATA: path.join(dir, "perfil"),
        LASCA_FOLDER_DIALOG: dialogDir, ANTHROPIC_BASE_URL: mock.url, ...env,
      } });
      apps.push(app);
      open.add(app);
      return app;
    },
    open: async (app, file) => {
      await app.evaluate(`openVideo(${JSON.stringify(file)})`);
      await app.waitFor(`state.video?.path === ${JSON.stringify(file)} && video.readyState >= 1`, { timeoutMs: 30_000, what: `abrir ${path.basename(file)}` });
    },
    noErrors: (app) => assert.deepEqual(app.errors, [], "erros no console da página"),
  };
  try {
    let timer;
    await Promise.race([flow.run(t), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`passou de ${FLOW_TIMEOUT / 60_000} min`)), FLOW_TIMEOUT); })])
      .finally(() => clearTimeout(timer));
    return { status: "passou" };
  } catch (e) {
    return { status: "falhou", reason: e.message.split("\n").slice(0, 6).join("\n") };
  } finally {
    for (const app of apps) { await app.close().catch(() => {}); open.delete(app); }
  }
}

(async () => {
  // A Lasca left open with debugging on the checks' port would make every flow wait and fail: stop once, here.
  if (await portInUse(PORT)) throw new Error(`a porta ${PORT} está ocupada: feche a Lasca que está aberta com depuração (${whoHolds(PORT)}) e rode de novo`);
  const t0 = Date.now();
  let flows = [...FLOWS, ...(downloadUrl ? [download] : [])];
  if (only.length) {
    const unknown = only.filter((n) => !flows.some((f) => f.name === n));
    if (unknown.length) throw new Error(`fluxo desconhecido: ${unknown.join(", ")}. Fluxos: ${[...FLOWS, download].map((f) => f.name).join(", ")}`);
    flows = flows.filter((f) => only.includes(f.name));
  }
  // The same folder the app downloads to (DEFAULT_DOWNLOADS in main.js): <the app's drive>\Lasca\Baixados.
  const sourceDir = process.env.LASCA_TEST_VIDEOS || path.join(path.parse(ROOT).root, "Lasca", "Baixados");
  const videos = fixtures({ dir: path.join(RUN_DIR, "videos"), sourceDir });
  const mock = await startMock();
  console.log(`Lasca · verificação do app · ${flows.length} fluxos · pasta de teste ${RUN_DIR}`);
  console.log(`Vídeos de origem (só leitura): ${sourceDir} · API simulada em ${mock.url}\n`);

  const results = [];
  for (const flow of flows) {
    console.log(`▶ ${flow.title} (${flow.name})`);
    const s = Date.now();
    const r = await runFlow(flow, { mock, videos });
    r.seconds = (Date.now() - s) / 1000;
    results.push({ flow, ...r });
    console.log(`  ${r.status.toUpperCase()} · ${fmt(r.seconds)}${r.reason ? `\n    ${r.reason.replace(/\n/g, "\n    ")}` : ""}\n`);
  }
  await mock.close();
  cleanup();

  // What the run must not leave behind.
  const leftovers = [];
  if (hash(SETTINGS) !== before) leftovers.push("data/settings.json mudou");
  if (fs.existsSync(BACKUP)) leftovers.push("o backup das preferências ficou em data/");
  if (!keep && fs.existsSync(RUN_DIR)) leftovers.push(`a pasta de teste não foi apagada: ${RUN_DIR}`);
  for (const [dir, was] of [[path.join(ROOT, "cache"), cacheBefore], [path.join(ROOT, "data"), dataBefore]]) {
    const extra = [...list(dir)].filter((f) => !was.has(f) && !(keep && path.join(dir, f) === RUN_DIR) && path.join(dir, f) !== LOG);
    if (extra.length) leftovers.push(`arquivos novos em ${path.relative(ROOT, dir)}/: ${extra.join(", ")}`);
  }
  const codeAfter = appCode();
  const changed = [...new Set([...codeBefore.keys(), ...codeAfter.keys()])].filter((f) => codeBefore.get(f) !== codeAfter.get(f));
  // A tool the test windows started and outlived its window would hold the port in the next run.
  for (const p of orphanTools(t0)) {
    kill(p.pid);
    leftovers.push(`processo órfão encerrado: ${describe(p)}`);
  }

  console.log("Resumo");
  for (const r of results) {
    console.log(`  ${r.status === "passou" ? "✔" : r.status === "pulado" ? "–" : "✘"} ${r.status.padEnd(7)} ${fmt(r.seconds).padStart(6)}  ${r.flow.title}${r.status === "pulado" ? ` (${r.reason})` : ""}`);
    // The reason under a failure too, so the tail of the output is enough to know what broke.
    if (r.status === "falhou") console.log(r.reason.split("\n").map((line) => `                     ${line}`).join("\n"));
  }
  console.log(`  ${leftovers.length ? "✘" : "✔"} limpeza: ${leftovers.length ? leftovers.join("; ") : "preferências do usuário intactas, nada ficou para trás"}`);
  if (changed.length) console.log(`  ✘ código: mudou durante a execução (${changed.join(", ")}); os fluxos não checaram todos o mesmo código, rode de novo`);
  if (systemTemp) console.log(`  · TEMP dos processos iniciados: dentro da pasta de teste (não em ${systemTemp})`);
  if (!downloadUrl) console.log("  · download pela rede não rodou (use --download <url>)");
  console.log(`  total: ${fmt((Date.now() - t0) / 1000)}${keep ? ` · pasta mantida: ${RUN_DIR}` : ""}`);
  process.exitCode = results.some((r) => r.status === "falhou") || leftovers.length || changed.length ? 1 : 0;
})().catch((e) => { console.error("FALHOU:", e.message); cleanup(); process.exit(1); });
