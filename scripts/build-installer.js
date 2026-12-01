// Builds the Lasca installer (ticket 28): dist\Lasca-Instalador-<version>.exe, a per-user NSIS installer
// with the app, the pinned FFmpeg and FFprobe, the Baixador (yt-dlp) and the face and speaker models.
//   npm run instalador
// The tools come from this PC's winget packages (they are too big for git). It stops, saying why, when
// FFmpeg isn't the pinned build with the whisper filter (CLAUDE.md, "Environment traps").
// Exported as build() for scripts/installer-check.js.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { hasWhisperFilter } = require("../src/media");

const ROOT = path.join(__dirname, "..");
const PINNED_FFMPEG = "N-121583-g4348bde2d2-20251031";
const TOOLS = path.join(ROOT, "cache", "instalador", "ferramentas");
const OUT = path.join(ROOT, "dist");

// The winget folder of a package: LASCA_FFMPEG_DIR / LASCA_YTDLP point elsewhere on another PC.
function wingetPackage(prefix) {
  const pkgs = path.join(os.homedir(), "AppData", "Local", "Microsoft", "WinGet", "Packages");
  const dir = fs.existsSync(pkgs) && fs.readdirSync(pkgs).find((d) => d.startsWith(prefix));
  return dir ? path.join(pkgs, dir) : null;
}

function findTools() {
  const ffmpegPkg = wingetPackage("yt-dlp.FFmpeg_");
  const pinned = PINNED_FFMPEG.slice(0, PINNED_FFMPEG.lastIndexOf("-")); // without the date
  const build = ffmpegPkg && fs.readdirSync(ffmpegPkg).find((d) => d.startsWith(`ffmpeg-${pinned}`));
  const bin = process.env.LASCA_FFMPEG_DIR || (build && path.join(ffmpegPkg, build, "bin"));
  const ytdlpPkg = wingetPackage("yt-dlp.yt-dlp_");
  const ytdlp = process.env.LASCA_YTDLP || (ytdlpPkg && path.join(ytdlpPkg, "yt-dlp.exe"));
  const fail = (msg) => { throw new Error(`Não dá para gerar o instalador: ${msg}`); };
  if (!bin || !fs.existsSync(path.join(bin, "ffmpeg.exe"))) {
    fail(`não encontrei o FFmpeg ${PINNED_FFMPEG}. Instale com: winget install --id yt-dlp.FFmpeg --exact --version ${PINNED_FFMPEG} --force (ou aponte LASCA_FFMPEG_DIR para a pasta bin dele).`);
  }
  const ffmpeg = path.join(bin, "ffmpeg.exe"), ffprobe = path.join(bin, "ffprobe.exe");
  const version = spawnSync(ffmpeg, ["-hide_banner", "-version"], { encoding: "utf8" }).stdout ?? "";
  if (!version.includes(pinned)) fail(`o FFmpeg em ${bin} não é o ${PINNED_FFMPEG}.`);
  // `-h filter=<name>` exits 0 even for a filter that doesn't exist: read the filter list, as the app does.
  if (!hasWhisperFilter(spawnSync(ffmpeg, ["-hide_banner", "-filters"], { encoding: "utf8" }).stdout ?? "")) fail(`o FFmpeg em ${bin} não tem o filtro whisper.`);
  if (!fs.existsSync(ffprobe)) fail(`falta o ffprobe.exe em ${bin}.`);
  if (!ytdlp || !fs.existsSync(ytdlp)) fail("não encontrei o yt-dlp (winget install yt-dlp.yt-dlp, ou aponte LASCA_YTDLP para ele).");
  return { ffmpeg, ffprobe, ytdlp, license: path.join(bin, "..", "LICENSE.txt") };
}

async function build({ log = console.log } = {}) {
  const tools = findTools();
  fs.rmSync(TOOLS, { recursive: true, force: true });
  fs.mkdirSync(TOOLS, { recursive: true });
  fs.copyFileSync(tools.ffmpeg, path.join(TOOLS, "ffmpeg.exe"));
  fs.copyFileSync(tools.ffprobe, path.join(TOOLS, "ffprobe.exe"));
  fs.copyFileSync(tools.ytdlp, path.join(TOOLS, "yt-dlp.exe"));
  if (fs.existsSync(tools.license)) fs.copyFileSync(tools.license, path.join(TOOLS, "FFmpeg-LICENSE.txt"));
  log(`ferramentas: FFmpeg ${PINNED_FFMPEG} com o filtro whisper, ${path.basename(tools.ytdlp)}`);

  const { version } = require("../package.json");
  // electron-builder keeps its downloads (NSIS) in the app folder: from the Claude desktop shell,
  // AppData is redirected (CLAUDE.md).
  process.env.ELECTRON_BUILDER_CACHE = path.join(ROOT, "cache", "electron-builder");
  const builder = require("electron-builder");
  const files = await builder.build({
    targets: builder.Platform.WINDOWS.createTarget("nsis", builder.Arch.x64),
    publish: "never",
    config: {
      appId: "br.lasca.app",
      productName: "Lasca",
      directories: { output: OUT },
      // The Electron already in node_modules, so nothing else is downloaded for it.
      electronDist: path.join(ROOT, "node_modules", "electron", "dist"),
      electronVersion: require("electron/package.json").version,
      // Plain files, not an asar archive: FFmpeg reads the models by path, and onnxruntime its .wasm.
      asar: false,
      files: [
        "main.js", "preload.js", "package.json", "src/**", "renderer/**",
        "models/rosto-ultraface-rfb-320.onnx", "models/fala-light-asd.onnx", "models/fala-light-asd.LICENSE.txt",
      ],
      extraResources: [{ from: TOOLS, to: "ferramentas" }],
      win: { target: "nsis", signAndEditExecutable: false },
      nsis: {
        oneClick: false,
        perMachine: false,
        allowToChangeInstallationDirectory: true,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        shortcutName: "Lasca",
        // Projects, preferences, caches and models stay (they live in <drive>\Lasca\Dados anyway).
        deleteAppDataOnUninstall: false,
        installerLanguages: ["pt_BR"],
        language: "1046",
        artifactName: "Lasca-Instalador-${version}.${ext}",
      },
    },
  });
  const exe = files.find((f) => f.endsWith(".exe"));
  log(`instalador: ${exe} (${(fs.statSync(exe).size / 1e6).toFixed(0)} MB, versão ${version})`);
  return exe;
}

module.exports = { build, PINNED_FFMPEG };

if (require.main === module) {
  build().catch((e) => { console.error(e.message); process.exit(1); });
}
