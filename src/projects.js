// One saved project per video: clips, the energy/scene analysis, the transcript and the caption
// choice, kept as JSON in <app>/data/projetos. Not in AppData (see src/settings.js). The renderer
// decides what goes in; this module only ties it to the video file and reads it back safely.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { cuesToSrt } = require("./media");

const DIR = path.join(require("./paths").dataDir, "projetos");
const VERSION = 1;

// Windows paths are case-insensitive: "D:\X.mp4" and "d:\x.mp4" are the same video.
const id = (file) => {
  const p = path.resolve(file);
  return crypto.createHash("sha1").update(process.platform === "win32" ? p.toLowerCase() : p).digest("hex").slice(0, 16);
};
const fileOf = (file) => path.join(DIR, `${id(file)}.json`);
const identity = (file) => {
  const st = fs.statSync(file);
  return { path: file, size: st.size, mtimeMs: st.mtimeMs };
};

// { status: "new" } when there is nothing to restore; "changed" when the video was replaced or edited
// since (size or date differ); "corrupt" when the file can't be read (it is kept aside as
// .corrompido.json); "restored" with the project otherwise.
function load(file) {
  const target = fileOf(file);
  let text;
  try {
    text = fs.readFileSync(target, "utf8");
  } catch {
    return { status: "new" };
  }
  let p;
  try {
    // Strip a BOM: Notepad and PowerShell add one when someone edits the file by hand.
    p = JSON.parse(text.replace(/^﻿/, ""));
    if (!p || typeof p !== "object" || Array.isArray(p) || !p.video || !Array.isArray(p.clips)) throw new Error("formato");
  } catch {
    try { fs.renameSync(target, target.replace(/\.json$/, ".corrompido.json")); } catch { /* next save overwrites it */ }
    return { status: "corrupt" };
  }
  const now = identity(file);
  if (p.video.size !== now.size || p.video.mtimeMs !== now.mtimeMs) return { status: "changed" };
  // The transcript's .srt lives in cache/, which may have been cleared: write it again from the cues.
  const t = p.transcript;
  if (t && Array.isArray(t.cues) && !(typeof t.srtPath === "string" && fs.existsSync(t.srtPath))) {
    t.srtPath = fileOf(file).replace(/\.json$/, ".srt");
    fs.writeFileSync(t.srtPath, cuesToSrt(t.cues), "utf8");
  }
  if (p.caption?.srtFile && !fs.existsSync(p.caption.srtFile)) p.caption = { source: "none" };
  return { status: "restored", project: p };
}

// `data` is whatever the renderer keeps ({ clips, selected, analysis, transcript, caption }).
function save(file, data) {
  const target = fileOf(file);
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, video: identity(file), savedAt: new Date().toISOString(), ...data }), "utf8");
  fs.renameSync(tmp, target);
  return target;
}

module.exports = { load, save, fileOf, DIR };
