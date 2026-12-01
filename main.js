const { app, BrowserWindow, ipcMain, dialog, shell } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const media = require("./src/media");
const whisper = require("./src/whisper");
const downloader = require("./src/downloader");
const settings = require("./src/settings");
const ai = require("./src/ai");
const faces = require("./src/faces");
const speakers = require("./src/speakers");
const projects = require("./src/projects");
const { safeName, fileNames } = require("./renderer/export");
const paths = require("./src/paths");
const jobs = require("./src/jobs");

let win;
// One slot per kind of long job (src/jobs.js): a new one cancels the one before. "Baixar", "Só transcrever"
// and "Transcrever" a file share one, since the page runs its queue one item at a time.
const slots = { ai: jobs.slot(), analysis: jobs.slot(), transcribe: jobs.slot(), download: jobs.slot(), export: jobs.slot() };

const VIDEO_EXTENSIONS = ["mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "flv"];
const AUDIO_EXTENSIONS = ["mp3", "m4a", "wav", "aac", "ogg", "opus", "flac", "wma"];

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: "#0e0f12",
    title: "Lasca",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
}

// The automated checks (scripts/check-app.js) keep Chromium's profile in their own test folder on D:;
// the installed app keeps it in Lasca\Dados with the rest of its data.
const userData = process.env.LASCA_USER_DATA || (paths.INSTALLED ? path.join(paths.dataDir, "perfil") : null);
if (userData) app.setPath("userData", userData);

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("will-quit", () => media.killAll());

// Progress keeps arriving from FFmpeg and yt-dlp for a moment after the window is closed; with the
// window gone there is no one to tell (sending would throw "Object has been destroyed").
const send = (channel, payload) => {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
};

ipcMain.handle("tools:check", () => media.checkTools());

// The renderer never sees or writes the stored API key; it goes through the ai:* handlers.
const isSecret = (k) => k.startsWith("apiKey");

ipcMain.handle("settings:get", () => {
  const s = settings.load();
  for (const k of Object.keys(s)) if (isSecret(k)) delete s[k];
  // Saved folders that are just the old defaults on C: follow the new defaults on D:.
  const oldClips = path.join(app.getPath("videos"), "Lasca");
  if (s.outputDir === oldClips) delete s.outputDir;
  if (s.dlFolder === path.join(oldClips, "Baixados")) delete s.dlFolder;
  // A caption file that was moved or deleted since last time falls back to "no captions".
  if (s.srtFile && !fs.existsSync(s.srtFile)) {
    delete s.srtFile;
    if (s.captionSource === "file") s.captionSource = "none";
  }
  return s;
});
ipcMain.handle("settings:set", (_e, patch) => {
  settings.save(Object.fromEntries(Object.entries(patch ?? {}).filter(([k]) => !isSecret(k))));
});

ipcMain.handle("ai:status", () => ai.status());
ipcMain.handle("ai:save-key", (_e, key) => ai.saveKey(key));
ipcMain.handle("ai:test", () => ai.testSaved());
ipcMain.handle("ai:remove-key", () => ai.removeKey());

// Errors cross IPC as plain messages, so the kind travels as a prefix the renderer strips.
ipcMain.handle("ai:pick-clips", (_e, args) => slots.ai.run(async (signal) => {
  try {
    return await ai.pickClips(args, signal);
  } catch (e) {
    throw new Error(`[${e.kind ?? "temporary"}] ${e.message}`);
  }
}));
ipcMain.handle("ai:cancel", () => slots.ai.cancel());

ipcMain.handle("video:pick", async () => {
  const res = await dialog.showOpenDialog(win, {
    title: "Escolha um vídeo longo",
    properties: ["openFile"],
    filters: [{ name: "Vídeos", extensions: VIDEO_EXTENSIONS }],
  });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle("video:load", async (_e, file) => {
  const info = await media.probe(file);
  return { ...info, url: pathToFileURL(file).href };
});

// The work on a video (clips, analysis, transcript, caption choice), saved by the page as it changes.
ipcMain.handle("project:load", (_e, file) => projects.load(file));
ipcMain.handle("project:save", (_e, { file, data }) => { projects.save(file, data); });
// Last save while the window closes: synchronous, so it lands before the page goes away.
ipcMain.on("project:save-sync", (e, { file, data }) => {
  try { projects.save(file, data); e.returnValue = true; } catch { e.returnValue = false; }
});

ipcMain.handle("video:analyze", (_e, { file, duration, options }) =>
  slots.analysis.run((signal) => media.analyze(file, duration, options, (p) => send("analyze:progress", p), signal)));
ipcMain.handle("video:cancel-analysis", () => slots.analysis.cancel());

// Face detection runs one range at a time (preview requests and exports share the queue and the cache).
let facesQueue = Promise.resolve();
let facesController = new AbortController();
// Keyed by size and modification time too: a file replaced at the same path must be probed again.
const probed = new Map();
async function probeOnce(file) {
  const st = fs.statSync(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (!probed.has(key)) probed.set(key, await media.probe(file));
  return probed.get(key);
}
// mode: "rosto" → followTrack() result; "duas" → pairTrack() result (two people stacked); "fala" →
// speakerTrack() result (whoever is speaking), with the user's corrections from clip.speakers.
function faceTrack(file, clip, aspect, mode, onProgress, exportSignal) {
  const { signal } = facesController;
  const job = facesQueue.then(async () => {
    if (signal.aborted || exportSignal?.aborted) throw jobs.canceled();
    const info = await probeOnce(file);
    const a = media.ASPECTS[aspect] ?? media.ASPECTS["9:16"];
    if (mode === "duas") return faces.pairClip(file, info, clip, a, onProgress, exportSignal ?? signal);
    if (mode === "fala") return speakers.speakerClip(file, info, clip, a.ratio, clip.speakers, onProgress, exportSignal ?? signal);
    return faces.trackClip(file, info, clip, a.ratio, onProgress, exportSignal ?? signal);
  });
  facesQueue = job.catch(() => {});
  return job;
}
ipcMain.handle("faces:track", (_e, { file, clip, aspect, mode }) =>
  faceTrack(file, clip, aspect, mode, (p) => send("faces:progress", { id: clip.id, progress: p })));
ipcMain.handle("faces:cancel", () => { facesController.abort(); facesController = new AbortController(); });

ipcMain.handle("video:thumbnail", (_e, { file, time }) => media.thumbnail(file, time));

ipcMain.handle("whisper:models", () => whisper.listModels());
ipcMain.handle("whisper:transcribe", (_e, { file, duration, options }) =>
  slots.transcribe.run((signal) => whisper.transcribe(file, duration, options, (p) => send("transcribe:progress", p), signal)));
ipcMain.handle("whisper:cancel", () => slots.transcribe.cancel());

ipcMain.handle("ytdlp:check", () => downloader.checkYtDlp());
ipcMain.handle("ytdlp:update", () => downloader.updateYtDlp());
// The first folder "Baixar" suggests, made so the folder window can open in it.
ipcMain.handle("download:folder", () => {
  try { fs.mkdirSync(DEFAULT_DOWNLOADS, { recursive: true }); } catch { /* the window opens above it */ }
  return DEFAULT_DOWNLOADS;
});

// Downloads one link and, if asked, transcribes it and saves the word-timed transcript beside the video.
ipcMain.handle("download:run", (_e, { id, url, outputDir, quality, transcribe }) => slots.download.run(async (signal) => {
  const report = (p) => send("download:progress", { id, ...p });
  const { file, meta } = await downloader.download(url, { outputDir, quality }, report, signal);
  const result = { file, meta, url: pathToFileURL(file).href };
  if (transcribe) {
    const info = await media.probe(file);
    const t = await whisper.transcribe(file, info.duration, transcribe,
      (p) => report({ stage: p.stage, progress: p.progress, meta }), signal);
    result.transcript = { cues: t.cues, cached: t.cached, saved: t.cues.length ? whisper.saveBeside(file, t.cues) : null };
  }
  return result;
}));
ipcMain.handle("download:cancel", () => slots.download.cancel());

// "Só transcrever" a link: only its sound is downloaded, into cache/, and deleted after Whisper (see
// whisper.transcribeLink), in the download slot.
ipcMain.handle("download:transcribe", (_e, { id, url, options }) => slots.download.run((signal) => {
  let meta = null;
  const report = (p) => send("download:progress", { id, ...p, meta: p.meta ?? meta });
  const fetchAudio = (dir) => downloader.download(url, { outputDir: dir, quality: "audio" },
    (p) => { meta = p.meta ?? meta; report({ ...p, stage: p.stage === "Juntando vídeo e áudio" ? "Separando o som" : "Baixando o som" }); }, signal);
  return whisper.transcribeLink(url, options, fetchAudio, report, signal);
}));

// "Transcrever" a video or audio file from the computer: the same Whisper run and cache as the editor.
// In the download slot, since the page runs both one at a time.
ipcMain.handle("transcript:file", (_e, { id, file, options }) => slots.download.run(async (signal) => {
  let info;
  try { info = await media.probe(file); } catch {
    throw new Error("Não consegui abrir esse arquivo. O formato não é suportado, ou o arquivo está corrompido.");
  }
  if (!info.hasAudio) throw new Error("Esse arquivo não tem áudio, então não há o que transcrever.");
  const t = await whisper.transcribe(file, info.duration, options, (p) => send("download:progress", { id, ...p }), signal);
  if (!t.cues.length) throw new Error("Não encontrei fala nesse arquivo.");
  return { cues: t.cues, cached: t.cached, url: pathToFileURL(file).href, duration: info.duration };
}));
// Every "Salvar" asks for the folder, starting in startDir; the files take the video's title or the
// file's name. Resolves with null when the window is cancelled.
ipcMain.handle("transcript:save", async (_e, { name, startDir, cues }) => {
  const dir = await chooseFolder("Onde salvar a transcrição", startDir);
  return dir ? whisper.saveTranscript(path.join(dir, fileBase(name)), cues) : null;
});
ipcMain.handle("media:pick", async () => {
  const res = await dialog.showOpenDialog(win, {
    title: "Escolha um vídeo ou áudio para transcrever",
    properties: ["openFile"],
    filters: [{ name: "Vídeos e áudios", extensions: [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS] }, { name: "Todos os arquivos", extensions: ["*"] }],
  });
  return res.canceled ? null : res.filePaths[0];
});
ipcMain.handle("clipboard:write", (_e, text) => require("electron").clipboard.writeText(text));

ipcMain.handle("srt:pick", async () => {
  const res = await dialog.showOpenDialog(win, {
    title: "Escolha um arquivo de legenda (.srt)",
    properties: ["openFile"],
    filters: [{ name: "Legendas SRT", extensions: ["srt"] }],
  });
  return res.canceled ? null : res.filePaths[0];
});

// Cues of a caption file chosen by the user, for the editor preview (same parser as the transcripts).
ipcMain.handle("srt:cues", (_e, file) => whisper.parseSrt(fs.readFileSync(file, "utf8").replace(/^﻿/, "")));

// Windows' folder window, opened at startDir (or the nearest folder above it that exists). The checks
// (scripts/check-app.js) answer it themselves: with LASCA_FOLDER_DIALOG set to a folder, each question
// is added to perguntas.jsonl there and the answer read from resposta.txt (missing or empty: cancelled).
async function chooseFolder(title, startDir) {
  let defaultPath = startDir || undefined;
  while (defaultPath && !fs.existsSync(defaultPath) && path.dirname(defaultPath) !== defaultPath) defaultPath = path.dirname(defaultPath);
  const fake = process.env.LASCA_FOLDER_DIALOG;
  if (fake) {
    fs.mkdirSync(fake, { recursive: true });
    fs.appendFileSync(path.join(fake, "perguntas.jsonl"), JSON.stringify({ title, defaultPath: defaultPath ?? null }) + "\n", "utf8");
    let answer = "";
    try { answer = fs.readFileSync(path.join(fake, "resposta.txt"), "utf8").replace(/^﻿/, "").trim(); } catch { /* cancelled */ }
    return answer || null;
  }
  const res = await dialog.showOpenDialog(win, { title, defaultPath, properties: ["openDirectory", "createDirectory"] });
  return res.canceled ? null : res.filePaths[0];
}
ipcMain.handle("folder:pick", (_e, opts) => chooseFolder(opts?.title ?? "Pasta de saída", opts?.startDir));

// Outputs default to <drive the app lives on>\Lasca (src/paths.js), not the user's Videos folder on C:.
const { OUTPUT_ROOT } = paths;
const DEFAULT_CLIPS = path.join(OUTPUT_ROOT, "Cortes");
const DEFAULT_DOWNLOADS = path.join(OUTPUT_ROOT, "Baixados");
ipcMain.handle("folder:default", () => DEFAULT_CLIPS);
// For the settings' footer: which Lasca this is, and where its data lives.
ipcMain.handle("app:about", () => ({ version: app.getVersion(), installed: paths.INSTALLED, dataDir: paths.dataDir }));
ipcMain.handle("path:reveal", (_e, p) => shell.showItemInFolder(p));
ipcMain.handle("path:open", (_e, p) => shell.openPath(p));

// A video title or file name for a transcript's files.
const fileBase = (name) => safeName(String(name ?? ""), 120) || "transcrição";

// Title, description and hashtags ready to paste, saved as a .txt with the same name as the video.
// When all three are empty there is no .txt: one left by an earlier export of the same name is removed.
function writePostText(videoPath, clip) {
  const title = (clip.title || "").trim();
  const description = (clip.description || "").trim();
  const hashtags = (clip.hashtags || "").trim();
  const textPath = videoPath.replace(/\.[^.\\/]+$/, ".txt");
  if (!title && !description && !hashtags) {
    try { fs.rmSync(textPath, { force: true }); } catch { /* a locked old .txt doesn't fail a video already written */ }
    return null;
  }
  const parts = [];
  if (title) parts.push(`Título:\n${title}`);
  if (description) parts.push(`Descrição:\n${description}`);
  if (hashtags) parts.push(`Hashtags:\n${hashtags}`);
  fs.writeFileSync(textPath, parts.join("\n\n") + "\n", "utf8");
  return textPath;
}

// The file each clip of an export is written to. "clips:existing" asks with the same names (ticket 44).
const exportNames = ({ source, clips, settings }) => fileNames(path.parse(source).name, clips, settings.aspect);

ipcMain.handle("clips:existing", (_e, job) =>
  exportNames(job).filter((name) => fs.existsSync(path.join(job.settings.outputDir, name))));

ipcMain.handle("clips:export", (_e, { source, clips, settings }) => slots.export.run(async (signal) => {
  fs.mkdirSync(settings.outputDir, { recursive: true });
  const names = exportNames({ source, clips, settings });
  const results = [];
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const outputPath = path.join(settings.outputDir, names[i]);
    send("export:progress", { id: clip.id, index: i, total: clips.length, progress: 0 });
    try {
      // Same cached detections and the same path as the editor preview, so what was shown is what's exported.
      if (clip.framing === "rosto" || clip.framing === "duas" || clip.framing === "fala") {
        try {
          const track = await faceTrack(source, clip, settings.aspect, clip.framing, (p) =>
            send("export:progress", { id: clip.id, index: i, total: clips.length, progress: 0, stage: clip.framing === "fala" ? "Vendo quem fala" : "Procurando rostos", stageProgress: p }), signal);
          if (clip.framing === "duas") clip.pair = track; else clip.track = track;
        } catch (e) {
          // As the card says: when detection fails the clip is exported centred, not dropped.
          if (signal.aborted) throw e;
          clip.focus = 0.5;
        }
      }
      await media.renderClip({ source, clip, settings, outputPath }, (p, stage) =>
        send("export:progress", { id: clip.id, index: i, total: clips.length, progress: p, ...stage }), signal);
      const textPath = writePostText(outputPath, clip);
      results.push({ id: clip.id, ok: true, path: outputPath, textPath });
    } catch (err) {
      results.push({ id: clip.id, ok: false, error: err.message });
      if (signal.aborted) break;
    }
  }
  return results;
}));
ipcMain.handle("clips:cancel-export", () => slots.export.cancel());
