// "Quem fala": in a wide shot with two or more people, the vertical crop goes to whoever is speaking.
// Who speaks comes from Light-ASD (Liao et al., CVPR 2023, MIT; models/fala-light-asd.onnx, 4.1 MB), an
// audio-visual active speaker detector: for each face it reads 112×112 grey crops of the mouth area at
// 25 fps plus the audio's MFCC and scores "this face is speaking" per frame. It runs locally through
// onnxruntime-web like the face detector; nothing leaves the machine. Scores are cached per video in
// cache/, per shot and set of people, so moving a clip's edge only scores the shots that changed.
//
// speakerTrack() turns the scores into crop keyframes (the same { shots: [{ points }] } as followTrack(),
// so focusAt() and trackExpr() serve the preview and the export) plus the turns the editor shows and
// lets the user correct. Shots with fewer than two people are framed exactly as "Seguir o rosto".
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { FFMPEG, missingTool } = require("./media");
const faces = require("./faces");

const paths = require("./paths");
const { canceled } = require("./jobs");
const MODEL = path.join(paths.shippedModels, "fala-light-asd.onnx");
const CACHE_DIR = paths.cacheDir;
const CACHE_VERSION = 1;
const VFPS = 25;          // the model's frame rate (and 4 MFCC rows per frame)
const SIZE = 112;         // face crop side, in model pixels
const CHUNK = 4 * VFPS;   // frames per model run: 4 s, enough context for its GRU
const BIN = 0.25;         // scores are kept as means over 0.25 s bins
const DECODE_W = 1280;    // frames are decoded at most this wide: enough for faces in a wide shot

// Turn-taking rules (measured on a real two-camera podcast episode, see ticket 11).
const WINDOW = 1.5;       // each instant is judged on the mean score over ±1.5 s
const HOLD = 1;           // another person must lead for 1 s before the crop moves: "aham" and laughs don't
const GAP = 2.5;          // and never twice within 2.5 s
const TRANSITION = 0.5;   // the crop pans to the new speaker over half a second

// ---------- MFCC ----------
// As python_speech_features.mfcc(signal, 16000, numcep=13, winlen=0.025, winstep=0.010), which the model
// was trained with: 26 filters, nfft 512, pre-emphasis 0.97 over the whole signal, rectangular window,
// lifter 22, c0 replaced by the log frame energy. Input: int16 samples at 16 kHz.
const SR = 16000, FL = 400, FS = 160, NFFT = 512, NF = 26, NC = 13, EPS = 2.220446049250313e-16;
const hz2mel = (h) => 2595 * Math.log10(1 + h / 700), mel2hz = (m) => 700 * (10 ** (m / 2595) - 1);
const BANK = (() => {
  const lo = hz2mel(0), hi = hz2mel(SR / 2);
  const bin = Array.from({ length: NF + 2 }, (_, i) => Math.floor(((NFFT + 1) * mel2hz(lo + ((hi - lo) * i) / (NF + 1))) / SR));
  return Array.from({ length: NF }, (_, j) => {
    const w = new Float64Array(NFFT / 2 + 1);
    for (let k = bin[j]; k < bin[j + 1]; k++) w[k] = (k - bin[j]) / (bin[j + 1] - bin[j]);
    for (let k = bin[j + 1]; k < bin[j + 2]; k++) w[k] = (bin[j + 2] - k) / (bin[j + 2] - bin[j + 1]);
    return w;
  });
})();
const LIFT = Float64Array.from({ length: NC }, (_, n) => 1 + 11 * Math.sin((Math.PI * n) / 22));
const DCT = Array.from({ length: NC }, (_, k) => Float64Array.from({ length: NF }, (_, n) =>
  Math.cos((Math.PI * k * (2 * n + 1)) / (2 * NF)) * Math.sqrt((k === 0 ? 1 : 2) / NF)));

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const p = i + j, q = p + len / 2;
        const vr = re[q] * cr - im[q] * ci, vi = re[q] * ci + im[q] * cr;
        re[q] = re[p] - vr; im[q] = im[p] - vi; re[p] += vr; im[p] += vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

function mfcc(samples) {
  const n = samples.length;
  const frames = n <= FL ? 1 : 1 + Math.ceil((n - FL) / FS);
  const out = new Float32Array(frames * NC);
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT), fb = new Float64Array(NF);
  const at = (i) => (i < n ? samples[i] - (i > 0 ? 0.97 * samples[i - 1] : 0) : 0);
  for (let f = 0; f < frames; f++) {
    re.fill(0); im.fill(0);
    for (let i = 0; i < FL; i++) re[i] = at(f * FS + i);
    fft(re, im);
    let energy = 0;
    const p = new Float64Array(NFFT / 2 + 1);
    for (let k = 0; k <= NFFT / 2; k++) { p[k] = (re[k] * re[k] + im[k] * im[k]) / NFFT; energy += p[k]; }
    for (let j = 0; j < NF; j++) {
      let s = 0;
      for (let k = 0; k <= NFFT / 2; k++) s += BANK[j][k] * p[k];
      fb[j] = Math.log(s === 0 ? EPS : s);
    }
    for (let c = 0; c < NC; c++) {
      let s = 0;
      for (let j = 0; j < NF; j++) s += DCT[c][j] * fb[j];
      out[f * NC + c] = s * LIFT[c];
    }
    out[f * NC] = Math.log(energy === 0 ? EPS : energy);
  }
  return { data: out, frames };
}

// ---------- Model ----------

let sessionPromise = null;
function session() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      if (!fs.existsSync(MODEL)) throw new Error("O modelo que detecta quem fala não está na pasta models/ do app.");
      const ort = require("onnxruntime-web");
      ort.env.logLevel = "error";
      ort.env.wasm.numThreads = 1;
      const s = await ort.InferenceSession.create(fs.readFileSync(MODEL), { logSeverityLevel: 3 });
      return { ort, s };
    })().catch((e) => { sessionPromise = null; throw e; });
  }
  return sessionPromise;
}

// Light-ASD's own crop (Columbia_test.py, cropScale 0.4, then the centre half of a 224 resize): a square
// 1.4 half-sides wide, from 0.3 half-sides above the face centre (mouth and chin), grey 110 outside.
function cropFace(frame, w, h, box, dst, off) {
  const side = 1.4 * box.s, x0 = box.cx - 0.7 * box.s, y0 = box.cy - 0.3 * box.s;
  const px = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 110 : frame[y * w + x]);
  for (let j = 0; j < SIZE; j++) {
    const y = y0 + ((j + 0.5) * side) / SIZE - 0.5, yi = Math.floor(y), fy = y - yi;
    for (let i = 0; i < SIZE; i++) {
      const x = x0 + ((i + 0.5) * side) / SIZE - 0.5, xi = Math.floor(x), fx = x - xi;
      dst[off + j * SIZE + i] = (px(xi, yi) * (1 - fx) + px(xi + 1, yi) * fx) * (1 - fy) + (px(xi, yi + 1) * (1 - fx) + px(xi + 1, yi + 1) * fx) * fy;
    }
  }
}

// Runs FFmpeg with stdout to onData; while an onData promise is pending, stdout is paused.
function runFFmpeg(args, onData, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { windowsHide: true });
    let err = "", chain = Promise.resolve(), failed = null;
    const kill = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (b) => {
      child.stdout.pause();
      chain = chain.then(() => onData(b)).catch((e) => { failed = e; kill(); }).finally(() => child.stdout.resume());
    });
    child.stderr.on("data", (b) => { err = (err + b).slice(-3000); });
    child.on("error", (e) => reject(e.code === "ENOENT" ? missingTool(FFMPEG) : e));
    child.on("close", async (code) => {
      await chain;
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) reject(canceled());
      else if (failed) reject(failed);
      else if (code !== 0) reject(new Error(err.trim().split(/\r?\n/).slice(-3).join("\n") || `ffmpeg saiu com código ${code}`));
      else resolve();
    });
  });
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

// Each person's face box (source pixels) at time t: the median of the detections of that person within
// 0.75 s; where the detector lost the face (profiles, a hand in front), the person's usual place in the shot.
function boxAt(samples, person, t, w, h) {
  const near = [];
  for (const s of samples) {
    if (Math.abs(s.t - t) > 0.75) continue;
    let best = null;
    for (const f of s.faces) {
      const cx = f[0] + f[2] / 2;
      if (Math.abs(cx - person.cx) < person.w * 0.8 && (!best || Math.abs(cx - person.cx) < Math.abs(best[0] + best[2] / 2 - person.cx))) best = f;
    }
    if (best) near.push(best);
  }
  const f = near.length ? [0, 1, 2, 3].map((k) => median(near.map((b) => b[k]))) : [person.cx - person.w / 2, person.cy - person.h / 2, person.w, person.h];
  return { cx: (f[0] + f[2] / 2) * w, cy: (f[1] + f[3] / 2) * h, s: Math.max(f[2] * w, f[3] * h) / 2 };
}

// Scores every person of one shot: for each, mean "speaking" scores (the model's logit) per BIN seconds
// from the shot start. One FFmpeg pass for the frames and one for the audio.
async function scoreShot(file, info, shot, people, samples, onProgress, signal) {
  const { ort, s } = await session();
  const w = Math.min(info.width, DECODE_W), h = 2 * Math.round((w * info.height) / info.width / 2);
  const dur = shot.end - shot.start;
  const pcm = [];
  await runFFmpeg(["-hide_banner", "-nostats", "-ss", shot.start.toFixed(3), "-t", dur.toFixed(3), "-i", file, "-vn", "-sn", "-ac", "1", "-ar", String(SR), "-f", "s16le", "pipe:1"],
    (b) => pcm.push(b), signal);
  const raw = Buffer.concat(pcm);
  const audio = mfcc(new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - (raw.length % 2))));

  const total = Math.floor(dur * VFPS);
  const perFrame = people.map(() => new Float32Array(total).fill(NaN));
  const chunk = people.map(() => new Float32Array(CHUNK * SIZE * SIZE));
  const runChunk = async (f0, n) => {
    // The audio may end a frame or two early; score only what both cover.
    n = Math.min(n, Math.floor(audio.frames / 4) - f0);
    if (n < 5) return;
    const a = new ort.Tensor("float32", audio.data.slice(f0 * 4 * NC, (f0 + n) * 4 * NC), [1, 4 * n, NC]);
    for (let k = 0; k < people.length; k++) {
      const out = await s.run({ audio: a, video: new ort.Tensor("float32", chunk[k].slice(0, n * SIZE * SIZE), [1, n, SIZE, SIZE]) });
      perFrame[k].set(out.score.data, f0);
    }
    onProgress?.(Math.min(1, (f0 + n) / total));
  };
  const frameBytes = w * h;
  let buf = Buffer.alloc(0), index = 0;
  // Frames are cropped as they arrive; every 4 s the model runs while FFmpeg's output waits.
  await runFFmpeg(["-hide_banner", "-nostats", "-ss", shot.start.toFixed(3), "-t", dur.toFixed(3), "-i", file, "-an", "-sn",
    "-vf", `fps=${VFPS},scale=${w}:${h},format=gray`, "-f", "rawvideo", "pipe:1"], async (b) => {
    buf = Buffer.concat([buf, b]);
    while (buf.length >= frameBytes) {
      const frame = buf.subarray(0, frameBytes);
      buf = buf.subarray(frameBytes);
      if (index >= total) continue;
      const i = index++, t = shot.start + i / VFPS;
      people.forEach((p, k) => cropFace(frame, w, h, boxAt(samples, p, t, w, h), chunk[k], (i % CHUNK) * SIZE * SIZE));
      if (i % CHUNK === CHUNK - 1) await runChunk(i - CHUNK + 1, CHUNK);
    }
  }, signal);
  const rest = index % CHUNK;
  if (rest) await runChunk(index - rest, rest);

  const bins = Math.ceil(dur / BIN);
  return perFrame.map((sc) => Array.from({ length: bins }, (_, b) => {
    let sum = 0, n = 0;
    for (let i = Math.round(b * BIN * VFPS); i < Math.min(total, Math.round((b + 1) * BIN * VFPS)); i++) if (!Number.isNaN(sc[i])) { sum += sc[i]; n++; }
    return n ? Math.round((sum / n) * 100) / 100 : null;
  }));
}

// ---------- Cache ----------

function cacheFile(file) {
  const st = fs.statSync(file);
  const id = crypto.createHash("sha1").update(`${file}|${st.size}|${st.mtimeMs}`).digest("hex").slice(0, 16);
  return path.join(CACHE_DIR, `${id}.fala.json`);
}

function loadCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile(file), "utf8").replace(/^﻿/, ""));
    if (c.version === CACHE_VERSION && c.shots && typeof c.shots === "object") return c;
  } catch { /* missing or corrupt: score again */ }
  return { version: CACHE_VERSION, shots: {} };
}

function saveCache(file, c) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const dest = cacheFile(file);
  fs.writeFileSync(dest + ".tmp", JSON.stringify(c));
  fs.renameSync(dest + ".tmp", dest);
}

// The people of a shot as the turns and the scores use them: left to right.
function shotPeople(det, shot) {
  const samples = det.samples.filter((s) => s.t >= shot.start + 0.1 && s.t < shot.end - 0.05);
  return { samples, people: faces.peopleOf(samples).sort((a, b) => a.cx - b.cx) };
}

// Scores of every shot of the clip with two or more people, from the cache or the model.
// Returns an array parallel to shotsOf(): { people: [cx], bins: [[score|null]] } or null.
async function scoreClip(file, info, det, start, end, onProgress, signal) {
  const shots = faces.shotsOf(start, end, det.cuts);
  const cache = loadCache(file);
  const jobs = shots.map((shot) => {
    const { samples, people } = shotPeople(det, shot);
    if (people.length < 2) return null;
    const key = `${shot.start.toFixed(2)}|${shot.end.toFixed(2)}|${people.map((p) => p.cx.toFixed(3)).join(",")}`;
    return { shot, samples, people, key };
  });
  const todo = jobs.filter((j) => j && !cache.shots[j.key]);
  const total = todo.reduce((s, j) => s + (j.shot.end - j.shot.start) * j.people.length, 0) || 1;
  let done = 0;
  for (const j of todo) {
    const weight = (j.shot.end - j.shot.start) * j.people.length;
    const bins = await scoreShot(file, info, j.shot, j.people, j.samples, (p) => onProgress?.(Math.min(1, (done + p * weight) / total)), signal);
    done += weight;
    cache.shots[j.key] = { people: j.people.map((p) => Math.round(p.cx * 1000) / 1000), bins };
    saveCache(file, cache);
  }
  onProgress?.(1);
  return jobs.map((j) => (j ? cache.shots[j.key] : null));
}

// ---------- Turns and crop path ----------

// Who speaks over one shot, from its bins: [{ start, end, k }] in shot-relative seconds. Each instant goes
// to the person with the best mean score over ±WINDOW; the crop follows only when that lead lasts HOLD
// seconds and the last move is GAP seconds old, and then moves where the new lead began.
function autoTurns(bins, dur) {
  const n = bins[0].length, P = bins.length, span = Math.round(WINDOW / BIN);
  const mean = (k, a, b) => {
    let s = 0, c = 0;
    for (let j = Math.max(0, a); j < Math.min(n, b); j++) if (bins[k][j] !== null) { s += bins[k][j]; c++; }
    return c ? s / c : -Infinity;
  };
  const best = (a, b) => { let k0 = 0; for (let k = 1; k < P; k++) if (mean(k, a, b) > mean(k0, a, b)) k0 = k; return k0; };
  const turns = [{ start: 0, k: best(0, Math.round(3 / BIN)) }];
  let cand = null, since = 0;
  for (let i = 0; i < n; i++) {
    const t = i * BIN, lead = best(i - span, i + span + 1);
    const cur = turns[turns.length - 1];
    if (lead === cur.k) { cand = null; continue; }
    if (lead !== cand) { cand = lead; since = t; }
    if (t + BIN - since >= HOLD && since - cur.start >= GAP && dur - since >= HOLD) {
      turns.push({ start: since, k: lead });
      cand = null;
    }
  }
  return turns.map((tn, i) => ({ start: tn.start, end: i + 1 < turns.length ? turns[i + 1].start : dur, k: tn.k }));
}

// Lays the user's corrections ({ a, b, x }: source seconds and the chosen face's centre) over the turns.
function applyCorrections(turns, corrections, offset, dur, people) {
  let out = turns.map((t) => ({ ...t, manual: false }));
  for (const c of corrections) {
    const a = Math.max(0, c.a - offset), b = Math.min(dur, c.b - offset);
    if (!(b - a > 0.05)) continue;
    let k = 0;
    people.forEach((p, i) => { if (Math.abs(p - c.x) < Math.abs(people[k] - c.x)) k = i; });
    const next = [];
    for (const t of out) {
      if (t.end <= a || t.start >= b) { next.push(t); continue; }
      if (t.start < a) next.push({ ...t, end: a });
      if (t.end > b) next.push({ ...t, start: b });
    }
    next.push({ start: a, end: b, k, manual: true });
    out = next.sort((x, y) => x.start - y.start);
  }
  // Neighbours with the same person become one turn (manual if either was).
  return out.reduce((acc, t) => {
    const last = acc[acc.length - 1];
    if (last && last.k === t.k && last.manual === t.manual) last.end = t.end;
    else acc.push({ ...t });
    return acc;
  }, []);
}

// Crop keyframes and turns for one clip.
//   scores: from scoreClip(), parallel to the clip's shots; cropW as in followTrack();
//   corrections: [{ a, b, x }] in source seconds and source x (0..1).
// Returns { shots: [{ start, end, face, points, people, turns: [{ start, end, x, manual }] }], hasFace,
// maxPeople } with times relative to the clip start, like followTrack(). A shot with fewer than two
// people is followTrack()'s own shot; its single turn names the face it follows (x null without one).
function speakerTrack(det, scores, clipStart, clipEnd, cropW, corrections = []) {
  const rel = (t) => Math.round((t - clipStart) * 1000) / 1000;
  const toFocus = (cx) => Math.round(Math.min(1, Math.max(0, (cx - cropW / 2) / (1 - cropW))) * 1000) / 1000;
  const shots = faces.shotsOf(clipStart, clipEnd, det.cuts).map((shot, si) => {
    const sc = scores[si];
    if (!sc || faces.fullWidth(cropW)) {
      const { samples, people } = shotPeople(det, shot);
      const [own] = faces.followTrack({ samples: det.samples, cuts: [] }, shot.start, shot.end, cropW).shots;
      const shift = (t) => Math.round((t + shot.start - clipStart) * 1000) / 1000;
      const x = own.face && people.length ? people.reduce((a, b) => (b.area > a.area ? b : a)).cx : null;
      return {
        start: rel(shot.start), end: rel(shot.end), face: own.face, people: people.map((p) => Math.round(p.cx * 1000) / 1000),
        points: own.points.map(([t, v]) => [shift(t), v]),
        turns: [{ start: rel(shot.start), end: rel(shot.end), x: x === null ? null : Math.round(x * 1000) / 1000, manual: false }],
      };
    }
    const dur = shot.end - shot.start;
    const turns = applyCorrections(autoTurns(sc.bins, dur), corrections, shot.start, dur, sc.people);
    const points = [];
    turns.forEach((t, i) => {
      const f = toFocus(sc.people[t.k]);
      if (i === 0) return points.push([rel(shot.start), f]);
      const prev = points[points.length - 1][1];
      if (f === prev) return;
      const at = rel(shot.start + t.start), to = Math.min(at + TRANSITION, rel(shot.start + t.end));
      if (at > points[points.length - 1][0]) points.push([at, prev]);
      points.push([Math.max(to, points[points.length - 1][0] + 0.001), f]);
    });
    return {
      start: rel(shot.start), end: rel(shot.end), face: true, people: sc.people, points,
      turns: turns.map((t) => ({ start: rel(shot.start + t.start), end: rel(shot.start + t.end), x: sc.people[t.k], manual: t.manual })),
    };
  });
  return { shots, hasFace: shots.some((s) => s.face), fullWidth: faces.fullWidth(cropW), maxPeople: Math.max(0, ...shots.map((s) => s.people.length)) };
}

// Everything the "Quem fala" mode needs for one clip: detection, scoring and the track.
async function speakerClip(file, info, clip, ratio, corrections, onProgress, signal) {
  const det = await faces.detectRange(file, info, clip.start, clip.end, (p) => onProgress?.(p * 0.3), signal);
  const scores = await scoreClip(file, info, det, clip.start, clip.end, (p) => onProgress?.(0.3 + p * 0.7), signal);
  return speakerTrack(det, scores, clip.start, clip.end, faces.cropWidth(info, ratio), Array.isArray(corrections) ? corrections : []);
}

module.exports = { speakerClip, speakerTrack, scoreClip, autoTurns, applyCorrections, mfcc, WINDOW, HOLD, GAP, TRANSITION, BIN };
