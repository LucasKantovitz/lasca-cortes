// Local speech-to-text through FFmpeg's built-in whisper filter (whisper.cpp).
// Models are downloaded once into the models folder; transcripts are cached per video in the cache
// folder (src/paths.js says where each one is).
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { run, probe, filterPath, FFMPEG, cuesToSrt, whisperReady, NO_WHISPER } = require("./media");
const shared = require("../renderer/shared");
const words = require("./words");

const paths = require("./paths");
const { canceled } = require("./jobs");
const MODEL_DIR = paths.whisperModels;
const CACHE_DIR = paths.cacheDir;
const HF = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/";

const MODELS = {
  tiny: { file: "ggml-tiny.bin", label: "Mínimo", size: "75 MB", note: "muito rápido, erra mais" },
  base: { file: "ggml-base.bin", label: "Básico", size: "142 MB", note: "rápido" },
  small: { file: "ggml-small.bin", label: "Bom", size: "466 MB", note: "bom em português" },
  turbo: { file: "ggml-large-v3-turbo-q5_0.bin", label: "Ótimo", size: "547 MB", note: "melhor qualidade, mais lento" },
};

const modelPath = (key) => path.join(MODEL_DIR, MODELS[key].file);

function listModels() {
  return Object.entries(MODELS).map(([key, m]) => ({ key, ...m, installed: fs.existsSync(modelPath(key)) }));
}

async function download(url, dest, onProgress, signal) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Download falhou (${res.status}) em ${url}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const part = dest + ".part";
  const out = fs.createWriteStream(part);
  let done = 0;
  try {
    for await (const chunk of res.body) {
      done += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
      if (total) onProgress?.(done / total);
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    fs.renameSync(part, dest);
  } catch (e) {
    out.destroy();
    fs.rmSync(part, { force: true });
    throw signal?.aborted ? canceled() : e;
  }
}

async function ensureModel(key, onProgress, signal) {
  if (!MODELS[key]) throw new Error(`Modelo desconhecido: ${key}`);
  const dest = modelPath(key);
  if (!fs.existsSync(dest)) await download(HF + MODELS[key].file, dest, onProgress, signal);
  return dest;
}

function cachePath(file, key, language) {
  const st = fs.statSync(file);
  const id = crypto.createHash("sha1").update(`${file}|${st.size}|${st.mtimeMs}|${key}|${language}`).digest("hex").slice(0, 16);
  return path.join(CACHE_DIR, `${id}.srt`);
}

function parseSrt(text) {
  const toSec = (t) => {
    const m = t.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : 0;
  };
  const cues = [];
  for (const block of text.replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n").filter(Boolean);
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const [start, end] = lines[i].split("-->").map(toSec);
    const body = lines.slice(i + 1).join(" ").trim();
    if (body) cues.push({ start, end, text: body });
  }
  return cues;
}

// The cues, each with where speech is in it (`speech`, see src/words.js), kept beside the .srt as
// <id>.palavras.json. A transcript cached before word timing existed gets it here, without running Whisper again.
async function withSpeech(file, srtPath, onProgress, signal) {
  const cues = parseSrt(fs.readFileSync(srtPath, "utf8").replace(/^﻿/, ""));
  const side = srtPath.replace(/\.srt$/, ".palavras.json");
  try {
    const saved = JSON.parse(fs.readFileSync(side, "utf8").replace(/^﻿/, ""));
    if (Array.isArray(saved) && saved.length === cues.length && saved.every(Array.isArray)) return cues.map((q, i) => ({ ...q, speech: saved[i] }));
  } catch { /* missing or unreadable: measured again below */ }
  onProgress({ stage: "Marcando o tempo de cada palavra", progress: 0 });
  const timed = words.withSpeech(cues, await words.loudness(file, signal));
  fs.writeFileSync(side, JSON.stringify(timed.map((q) => q.speech)), "utf8");
  return timed;
}

async function transcribe(file, duration, { model, language }, onProgress, signal) {
  const out = cachePath(file, model, language);
  if (fs.existsSync(out)) return { srtPath: out, cues: await withSpeech(file, out, onProgress, signal), cached: true };
  if (!(await whisperReady())) throw new Error(NO_WHISPER);

  const modelFile = await ensureModel(model, (p) => onProgress({ stage: `Baixando modelo ${MODELS[model].label} (${MODELS[model].size})`, progress: p }), signal);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = out + ".tmp";
  fs.rmSync(tmp, { force: true });

  // No VAD model: in FFmpeg's filter it re-scans the buffer and made transcription ~40x slower.
  // A 30 s queue gives Whisper enough context to keep sentences whole.
  const whisper = [
    `model='${filterPath(modelFile)}'`,
    `language=${language}`,
    "queue=30",
    `destination='${filterPath(tmp)}'`,
    "format=srt",
  ].join(":");

  onProgress({ stage: "Transcrevendo", progress: 0 });
  await run(FFMPEG, ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", `aresample=16000,whisper=${whisper}`, "-f", "null", "-progress", "pipe:1", "-"], {
    signal,
    onStdoutLine: (line) => {
      const m = line.match(/^out_time_(?:ms|us)=(\d+)/);
      if (m && duration) onProgress({ stage: "Transcrevendo", progress: Math.min(1, Number(m[1]) / 1e6 / duration) });
    },
  });
  if (!fs.existsSync(tmp)) throw new Error("O Whisper não gerou legenda. O vídeo tem fala?");
  fs.renameSync(tmp, out);
  return { srtPath: out, cues: await withSpeech(file, out, onProgress, signal), cached: false };
}

// Links that open the same video share one transcript. A YouTube link in any of its forms (youtu.be/ID,
// watch?v=ID, shorts/, live/, embed/; www., m., music.) comes down to the video id; any other link loses
// its #fragment, "www." and the sharing trackers (utm_*, si, fbclid…), with the rest kept in order.
const YOUTUBE_HOST = /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com)$/;
const TRACKER = /^(?:utm_\w+|si|fbclid|gclid|igsh|igshid)$/i;
function linkKey(url) {
  let u;
  try { u = new URL(String(url).trim()); } catch { return String(url).trim(); }
  const host = u.hostname.toLowerCase();
  const video = host === "youtu.be" ? u.pathname.split("/")[1]
    : YOUTUBE_HOST.test(host) ? (u.pathname === "/watch" ? u.searchParams.get("v") : u.pathname.match(/^\/(?:shorts|live|embed|v)\/([^/]+)/)?.[1])
      : null;
  if (video && /^[\w-]{11}$/.test(video)) return `youtube:${video}`;
  const kept = [...u.searchParams].filter(([k]) => !TRACKER.test(k)).sort(([a], [b]) => a.localeCompare(b));
  const query = new URLSearchParams(kept).toString();
  return `${host.replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${query ? `?${query}` : ""}`;
}

// "Só transcrever" a link: fetchAudio(dir) downloads only its sound into a folder of its own inside
// cache/, deleted when the transcript is done (or fails), so neither the video nor the sound stays on the
// computer. The cues, word timing included, are kept by link, model and language as <id>.link.json, so the
// same link again needs no download and no Whisper.
async function transcribeLink(url, { model, language }, fetchAudio, onProgress, signal) {
  const id = crypto.createHash("sha1").update(`link|${linkKey(url)}|${model}|${language}`).digest("hex").slice(0, 16);
  const out = path.join(CACHE_DIR, `${id}.link.json`);
  try {
    const saved = JSON.parse(fs.readFileSync(out, "utf8").replace(/^﻿/, ""));
    if (Array.isArray(saved.cues) && saved.cues.length) return { cues: saved.cues, meta: saved.meta ?? null, cached: true };
  } catch { /* not transcribed yet, or unreadable: done again below */ }
  if (!(await whisperReady())) throw new Error(NO_WHISPER);

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  // A sound left by a run the app's closing cut short (its finally never ran).
  for (const old of fs.readdirSync(CACHE_DIR).filter((n) => n.startsWith("so-transcrever-"))) {
    try { fs.rmSync(path.join(CACHE_DIR, old), { recursive: true, force: true }); } catch { /* still in use: next time */ }
  }
  const dir = fs.mkdtempSync(path.join(CACHE_DIR, "so-transcrever-"));
  let fileCache = null; // the sound's own Whisper cache entry, which names a path about to disappear
  try {
    const { file, meta } = await fetchAudio(dir);
    fileCache = cachePath(file, model, language);
    let duration;
    try { ({ duration } = await probe(file)); } catch {
      throw new Error("Não consegui abrir o som baixado desse link. Tente de novo.");
    }
    const t = await transcribe(file, duration, { model, language }, onProgress, signal);
    if (!t.cues.length) throw new Error("Não encontrei fala nesse link.");
    fs.writeFileSync(out, JSON.stringify({ meta, cues: t.cues }), "utf8");
    return { cues: t.cues, meta, cached: false };
  } finally {
    // A file still locked is left for the next run to remove, so the user keeps the real error.
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      for (const f of fileCache ? [fileCache, fileCache + ".tmp", fileCache.replace(/\.srt$/, ".palavras.json")] : []) fs.rmSync(f, { force: true });
    } catch { /* removed at the start of the next "Só transcrever" */ }
  }
}

// Saves a transcript, every word with its time (LascaShared.sentences), as <base>.txt (time and word,
// a line each), <base>.srt (a caption per sentence) and <base>.palavras.srt (a caption per word, for
// editors such as CapCut and Premiere). saveBeside puts them next to a video, with its name.
function saveBeside(videoFile, cues) {
  return saveTranscript(videoFile.replace(/\.[^.\\/]+$/, ""), cues);
}
function saveTranscript(base, cues) {
  const sents = shared.sentences(cues);
  const files = { txt: base + ".txt", srt: base + ".srt", words: base + ".palavras.srt" };
  fs.writeFileSync(files.txt, shared.timedText(sents), "utf8");
  fs.writeFileSync(files.srt, cuesToSrt(sents.map((x) => ({ start: x.a, end: Math.max(x.b, x.a + 0.01), text: x.words.map((w) => w.text).join(" ") }))), "utf8");
  fs.writeFileSync(files.words, cuesToSrt(sents.flatMap((x) => x.words.map((w) => ({ start: w.a, end: Math.max(w.b, w.a + 0.01), text: w.text })))), "utf8");
  return files;
}

module.exports = { listModels, transcribe, transcribeLink, linkKey, parseSrt, saveBeside, saveTranscript };
