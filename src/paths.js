// Where the Lasca keeps things. Run from the code (npm start, the checks), it uses the repository's own
// folders and the tools on PATH, as before. The installed app (ticket 28) can't write to its program
// folder: it keeps its data in <drive>\Lasca\Dados, beside the exported clips, and runs the FFmpeg and
// the Baixador it came with (resources\ferramentas).
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
// `electron .` sets process.defaultApp; the installed app doesn't, and plain Node (the checks) has no Electron.
const INSTALLED = Boolean(process.versions.electron) && !process.defaultApp;
const OUTPUT_ROOT = path.join(path.parse(INSTALLED ? process.execPath : ROOT).root, "Lasca");
const DATA = path.join(OUTPUT_ROOT, "Dados");
const TOOLS = INSTALLED ? path.join(process.resourcesPath, "ferramentas") : null;

module.exports = {
  INSTALLED,
  OUTPUT_ROOT,
  installedData: DATA,
  // Preferences (settings.json) and projects. scripts/check-app.js points LASCA_DATA_DIR and
  // LASCA_CACHE_DIR at a test folder, so the checks never touch the real ones.
  dataDir: process.env.LASCA_DATA_DIR || (INSTALLED ? DATA : path.join(ROOT, "data")),
  cacheDir: process.env.LASCA_CACHE_DIR || (INSTALLED ? path.join(DATA, "cache") : path.join(ROOT, "cache")),
  // The face and speaker models ship with the app; Whisper's are downloaded on first use.
  shippedModels: path.join(ROOT, "models"),
  whisperModels: INSTALLED ? path.join(DATA, "modelos") : path.join(ROOT, "models"),
  // A tool the installed app brought (ffmpeg, ffprobe, yt-dlp); from the code, the one on PATH.
  tool: (name) => (TOOLS ? path.join(TOOLS, `${name}.exe`) : name),
  // The installed app's own copy of the Baixador, the one "Atualizar o baixador" updates (ticket 29).
  baixador: INSTALLED ? path.join(DATA, "ferramentas", "yt-dlp.exe") : null,
};
