// Local face detection and the "follow the face" crop path.
// FFmpeg samples small frames (and scene cuts) from a time range; UltraFace RFB-320 (ONNX, 1.2 MB,
// shipped in models/) runs on them through onnxruntime-web's WebAssembly backend, so there is no
// native addon and nothing leaves the machine. Detections are cached per video in cache/, on a
// fixed time grid, so editing a clip's edges only detects the new seconds.
//
// Reusable pieces for other framing modes: detectRange() gives raw faces per sample and the cuts;
// shotsOf() splits a clip into shots; followTrack() turns them into crop keyframes; peopleOf() and
// pairTrack() find the people of a shot and frame two of them stacked ("Duas pessoas").
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { FFMPEG, missingTool } = require("./media"); // media.js only requires this module lazily, inside renderClip
const { focusAt, halfHeights } = require("../renderer/shared");

const paths = require("./paths");
const { canceled } = require("./jobs");
const MODEL = path.join(paths.shippedModels, "rosto-ultraface-rfb-320.onnx");
const CACHE_DIR = paths.cacheDir;
const IN_W = 320, IN_H = 240;
const FPS = 4;            // samples per second
const MIN_SCORE = 0.7;
const SCENE = 0.3;        // same threshold as the scene-cut pass in media.js
const CACHE_VERSION = 1;

// ---------- Detector ----------

let sessionPromise = null;
function session() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      if (!fs.existsSync(MODEL)) throw new Error("O modelo de detecção de rosto não está na pasta models/ do app.");
      const ort = require("onnxruntime-web");
      ort.env.logLevel = "error";
      ort.env.wasm.numThreads = 1;
      const s = await ort.InferenceSession.create(fs.readFileSync(MODEL), { logSeverityLevel: 3 });
      return { ort, s };
    })().catch((e) => { sessionPromise = null; throw e; });
  }
  return sessionPromise;
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter || 1);
}

// One RGB frame (IN_W × IN_H, letterboxed) → faces as [x, y, w, h, score], normalized to the source frame.
async function detectFrame(rgb, box) {
  const { ort, s } = await session();
  const n = IN_W * IN_H;
  const data = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    data[i] = (rgb[i * 3] - 127) / 128;
    data[n + i] = (rgb[i * 3 + 1] - 127) / 128;
    data[2 * n + i] = (rgb[i * 3 + 2] - 127) / 128;
  }
  const out = await s.run({ input: new ort.Tensor("float32", data, [1, 3, IN_H, IN_W]) });
  const scores = out.scores.data, boxes = out.boxes.data;
  const cand = [];
  for (let i = 0; i < scores.length / 2; i++) {
    if (scores[i * 2 + 1] >= MIN_SCORE) cand.push([boxes[i * 4], boxes[i * 4 + 1], boxes[i * 4 + 2], boxes[i * 4 + 3], scores[i * 2 + 1]]);
  }
  cand.sort((a, b) => b[4] - a[4]);
  const kept = [];
  for (const c of cand) if (kept.every((k) => iou(k, c) < 0.3)) kept.push(c);
  // From the padded model input back to the source frame.
  return kept.map(([x1, y1, x2, y2, sc]) => {
    const fx = (v) => (v * IN_W - box.x) / box.w, fy = (v) => (v * IN_H - box.y) / box.h;
    const r = (v) => Math.round(v * 1000) / 1000;
    return [r(fx(x1)), r(fy(y1)), r(fx(x2) - fx(x1)), r(fy(y2) - fy(y1)), r(sc)];
  });
}

// Where the picture sits inside the letterboxed model input (same rounding as FFmpeg's scale/pad).
function contentBox(width, height) {
  const k = Math.min(IN_W / width, IN_H / height);
  const w = Math.min(IN_W, 2 * Math.round((width * k) / 2)), h = Math.min(IN_H, 2 * Math.round((height * k) / 2));
  return { x: Math.floor((IN_W - w) / 2), y: Math.floor((IN_H - h) / 2), w, h };
}

// ---------- Cache ----------

function cacheFile(file) {
  const st = fs.statSync(file);
  const id = crypto.createHash("sha1").update(`${file}|${st.size}|${st.mtimeMs}`).digest("hex").slice(0, 16);
  return path.join(CACHE_DIR, `${id}.rostos.json`);
}

function loadCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile(file), "utf8").replace(/^﻿/, ""));
    if (c.version === CACHE_VERSION && c.fps === FPS && c.samples && Array.isArray(c.cuts)) {
      delete c.covered; // written by the first version of this cache, never read
      return c;
    }
  } catch { /* missing or corrupt: detect again */ }
  return { version: CACHE_VERSION, fps: FPS, samples: {}, cuts: [] };
}

function saveCache(file, c) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const dest = cacheFile(file);
  fs.writeFileSync(dest + ".tmp", JSON.stringify(c));
  fs.renameSync(dest + ".tmp", dest);
}

// ---------- Sampling ----------

// Runs FFmpeg once over [from, to) (grid-aligned): RGB frames at FPS to stdout, scene cuts on stderr.
function sampleRange(file, info, from, to, onFrame, signal) {
  const box = contentBox(info.width, info.height);
  const graph =
    `[0:v]scale=${box.w}:${box.h},setsar=1,pad=${IN_W}:${IN_H}:${box.x}:${box.y},split[a][b];` +
    // The first frame always passes, or FFmpeg fails on a range with no cut at all; it's skipped below.
    `[a]select='gt(scene,${SCENE})+eq(n,0)',metadata=print[c];[b]fps=${FPS}:round=down,format=rgb24[f]`;
  const args = [
    "-hide_banner", "-nostats", "-ss", from.toFixed(3), "-t", (to - from).toFixed(3), "-i", file, "-an", "-sn",
    "-filter_complex", graph, "-map", "[c]", "-f", "null", "-", "-map", "[f]", "-f", "rawvideo", "pipe:1",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { windowsHide: true });
    const frameBytes = IN_W * IN_H * 3;
    const cuts = [];
    let buf = Buffer.alloc(0), index = 0, chain = Promise.resolve(), err = "", line = "", failed = null, firstSkipped = false;
    const kill = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= frameBytes) {
        const frame = buf.subarray(0, frameBytes);
        buf = buf.subarray(frameBytes);
        const i = index++;
        child.stdout.pause();
        chain = chain.then(() => onFrame(i, frame, box)).catch((e) => { failed = e; kill(); }).finally(() => child.stdout.resume());
      }
    });
    child.stderr.on("data", (chunk) => {
      const text = line + chunk.toString();
      const lines = text.split(/\r?\n/);
      line = lines.pop();
      for (const l of lines) {
        const m = l.match(/pts_time:([\d.]+)/);
        // The first selected frame is always n=0 (forced through by the graph), never a cut. Skip it by
        // position: after a seek its timestamp is about one frame, not 0, so a time test lets it through.
        if (m) { if (firstSkipped) cuts.push(from + Number(m[1])); else firstSkipped = true; }
        else err = (err + l + "\n").slice(-4000);
      }
    });
    child.on("error", (e) => reject(e.code === "ENOENT" ? missingTool(FFMPEG) : e));
    child.on("close", async (code) => {
      await chain;
      if (signal?.aborted) reject(canceled());
      else if (failed) reject(failed);
      else if (code !== 0) reject(new Error(err.trim().split(/\r?\n/).slice(-3).join("\n") || `ffmpeg saiu com código ${code}`));
      else resolve(cuts);
    });
  });
}

const snap = (t) => Math.round(t * FPS) / FPS;

// Detects faces over [start, end] of the video, reusing cached samples.
// Returns { samples: [{ t, faces: [[x, y, w, h, score]] }], cuts: [t] } in source time and coordinates.
async function detectRange(file, info, start, end, onProgress, signal) {
  const cache = loadCache(file);
  const from = Math.floor(start * FPS) / FPS, to = Math.min(info.duration, Math.ceil(end * FPS) / FPS);
  const want = [];
  // A grid point in the video's last sample interval never gets a frame (the fps filter drops it).
  for (let k = Math.round(from * FPS); k / FPS < to && k / FPS <= info.duration - 1 / FPS + 1e-6; k++) want.push(k);
  const missing = want.filter((k) => !(k in cache.samples));
  if (missing.length) {
    // Each run of consecutive missing points is sampled on its own, so extending both ends of a clip
    // doesn't detect the cached middle again. A run starts one point early when that point exists:
    // the scene filter never reports a cut on the first frame it sees, so a cut right at the run's
    // first point would otherwise be lost.
    const runs = [];
    for (const k of missing) {
      const last = runs[runs.length - 1];
      if (last && k === last[1]) last[1] = k + 1;
      else runs.push([k, k + 1]);
    }
    const spans = runs.map(([k0, k1]) => [Math.max(0, k0 - 1) / FPS, Math.min(info.duration, k1 / FPS)]);
    const total = spans.reduce((s, [a, b]) => s + Math.round((b - a) * FPS), 0) || 1;
    let done = 0;
    onProgress?.(0);
    for (const [a, b] of spans) {
      const cuts = await sampleRange(file, info, a, b, async (i, frame, box) => {
        cache.samples[Math.round(a * FPS) + i] = await detectFrame(frame, box);
        onProgress?.(Math.min(1, ++done / total));
      }, signal);
      cache.cuts = [...cache.cuts.filter((t) => t < a + 0.01 || t >= b), ...cuts].sort((x, y) => x - y);
    }
    // The fps filter drops a last grid point too close to the end of the video; record it as empty, or
    // every later call would sample that frameless stretch again, and FFmpeg fails on it.
    for (const k of missing) if (!(k in cache.samples)) cache.samples[k] = [];
    saveCache(file, cache);
  }
  onProgress?.(1);
  return {
    samples: want.filter((k) => k in cache.samples).map((k) => ({ t: k / FPS, faces: cache.samples[k] })),
    cuts: cache.cuts.filter((t) => t > start && t < end),
  };
}

// ---------- Crop path ----------

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const clamp01 = (v) => Math.min(1, Math.max(0, v));

// Splits [start, end] at the scene cuts; a cut closer than half a second to another is dropped.
function shotsOf(start, end, cuts) {
  const edges = [start];
  for (const t of cuts) if (t - edges[edges.length - 1] >= 0.5 && end - t >= 0.5) edges.push(t);
  edges.push(end);
  return edges.slice(0, -1).map((a, i) => ({ start: a, end: edges[i + 1] }));
}

// Groups every face seen in a shot by horizontal position: one group per person, as long as people
// don't swap places. Sorted by total face area, biggest first. Each group: { cx, area, items: [{ i, cx, area }] }.
function faceGroups(samples) {
  const all = [];
  samples.forEach((s, i) => s.faces.forEach((f) => all.push({ i, cx: f[0] + f[2] / 2, cy: f[1] + f[3] / 2, area: f[2] * f[3], w: f[2], h: f[3] })));
  if (!all.length) return [];
  all.sort((a, b) => a.cx - b.cx);
  const gap = Math.max(0.02, median(all.map((f) => f.w)) * 0.5);
  const groups = [];
  for (const f of all) {
    const g = groups[groups.length - 1];
    if (g && f.cx - g.last <= gap) { g.items.push(f); g.last = f.cx; g.area += f.area; }
    else groups.push({ items: [f], last: f.cx, area: f.area });
  }
  for (const g of groups) g.cx = median(g.items.map((f) => f.cx));
  return groups.sort((a, b) => b.area - a.area);
}

// The face to follow in one shot: the group with the most face area (the person in a close-up, the
// most present one in a wide shot). Returns its centre x per sample (null where it wasn't found).
function mainFacePath(samples) {
  const [best] = faceGroups(samples);
  if (!best) return null;
  const path = samples.map(() => null);
  for (const f of best.items) {
    // Two faces of the same group in one sample: keep the one nearest the group's usual place.
    if (path[f.i] === null || Math.abs(f.cx - best.cx) < Math.abs(path[f.i].cx - best.cx)) path[f.i] = f;
  }
  return path.map((f) => (f ? f.cx : null));
}

// Turns face detections into crop keyframes for one clip.
//   cropW: crop width as a fraction of the source width (≥ 1 means nothing is cut sideways).
// Returns { shots: [{ start, end, face, points: [[t, focus]] }], hasFace, fullWidth } with times relative
// to the clip start and focus in the same 0..1 units as the manual control ((iw - ow) * focus). fullWidth:
// the format takes the whole width, so no face is looked for and hasFace says nothing about the video.
// Inside a shot the crop holds still while the face stays within a small dead zone; otherwise it
// follows a median-filtered, averaged path, so detection noise never makes it shake. At a cut it jumps.
function followTrack(det, clipStart, clipEnd, cropW) {
  const shots = shotsOf(clipStart, clipEnd, det.cuts).map((shot) => {
    const samples = det.samples.filter((s) => s.t >= shot.start + 0.1 && s.t < shot.end - 0.05);
    const rel = (t) => Math.round((t - clipStart) * 1000) / 1000;
    const out = { start: rel(shot.start), end: rel(shot.end), face: false, points: [[rel(shot.start), 0.5]] };
    if (fullWidth(cropW)) return out;
    const path = samples.length ? mainFacePath(samples) : null;
    const found = path ? path.map((x, i) => [samples[i].t, x]).filter(([, x]) => x !== null) : [];
    // A face seen in under a fifth of the shot's samples is more likely a false detection.
    if (found.length < Math.max(1, samples.length * 0.2)) return out;
    out.face = true;
    const toFocus = (cx) => Math.round(clamp01((cx - cropW / 2) / (1 - cropW)) * 1000) / 1000;

    // Median over ~1.25 s, then a ~2 s moving average.
    const xs = found.map(([, x]) => x);
    const med = xs.map((_, i) => median(xs.slice(Math.max(0, i - 2), i + 3)));
    const smooth = med.map((_, i) => { const w = med.slice(Math.max(0, i - 4), i + 5); return w.reduce((a, b) => a + b, 0) / w.length; });
    // Held at the middle of the face's range, so it drifts equally either way.
    const lo = Math.min(...smooth), hi = Math.max(...smooth), center = (lo + hi) / 2;
    const deadZone = cropW * 0.12;
    if (hi - lo <= 2 * deadZone) {
      out.points = [[rel(shot.start), toFocus(center)]];
      return out;
    }
    // Keyframes every half second, then drop the ones a straight line already explains.
    const pts = [];
    for (let i = 0; i < found.length; i += 2) pts.push([rel(found[i][0]), toFocus(smooth[i])]);
    pts.unshift([rel(shot.start), pts[0][1]]);
    out.points = simplify(pts, 0.02);
    return out;
  });
  return { shots, hasFace: shots.some((s) => s.face), fullWidth: fullWidth(cropW) };
}

// Ramer–Douglas–Peucker on [t, v] points, tolerance in v units.
function simplify(pts, eps) {
  if (pts.length < 3) return pts;
  const [a, b] = [pts[0], pts[pts.length - 1]];
  let worst = 0, at = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const v = a[1] + ((b[1] - a[1]) * (pts[i][0] - a[0])) / (b[0] - a[0] || 1);
    const d = Math.abs(pts[i][1] - v);
    if (d > worst) { worst = d; at = i; }
  }
  if (worst <= eps) return [a, b];
  return [...simplify(pts.slice(0, at + 1), eps).slice(0, -1), ...simplify(pts.slice(at), eps)];
}

// focusAt(track, t): crop position at time t (relative to the clip start), from renderer/shared.js,
// which the editor preview uses too. trackExpr() mirrors it exactly.

// FFmpeg expression of focusAt() in terms of the frame time `t` (seconds from the clip start).
// A flat sum of gated terms, so long tracks don't nest deeply.
function trackExpr(track) {
  const n = (v) => Number(v.toFixed(4)).toString();
  const terms = [];
  track.shots.forEach((shot, si) => {
    const s0 = si === 0 ? -1e6 : shot.start, s1 = si === track.shots.length - 1 ? 1e6 : shot.end;
    const p = shot.points;
    const pieces = [{ a: s0, b: p[0][0], value: n(p[0][1]) }];
    for (let i = 0; i < p.length; i++) {
      const b = i === p.length - 1 ? s1 : p[i + 1][0];
      const value = i === p.length - 1 || p[i + 1][1] === p[i][1]
        ? n(p[i][1])
        : `(${n(p[i][1])}+${n(p[i + 1][1] - p[i][1])}*(t-${n(p[i][0])})/${n(p[i + 1][0] - p[i][0])})`;
      pieces.push({ a: Math.max(p[i][0], s0), b: Math.min(b, s1), value });
    }
    for (const { a, b, value } of pieces) if (b > a) terms.push(`gte(t,${n(a)})*lt(t,${n(b)})*${value}`);
  });
  return terms.join("+") || "0.5";
}

// ---------- Two people stacked ----------

// The people of one shot: face groups seen in at least a fifth of its samples (fewer is more likely a
// false detection), biggest first, each with its median face box { cx, cy, w, h } and `seen` (0..1).
function peopleOf(samples) {
  if (!samples.length) return [];
  return faceGroups(samples)
    .map((g) => ({ g, seen: new Set(g.items.map((f) => f.i)).size / samples.length }))
    .filter(({ seen }) => seen >= 0.2)
    .map(({ g, seen }) => ({
      cx: g.cx, cy: median(g.items.map((f) => f.cy)), w: median(g.items.map((f) => f.w)), h: median(g.items.map((f) => f.h)),
      area: g.area, seen,
    }));
}

// Where a face sits inside its half: centred across, a bit below the middle, so the title at the top
// of the frame and the caption on the seam between the halves don't cover it.
const FACE_Y = 0.55;
const FACE_ZOOM = 3.2; // window height = this × face height

// Frames the two biggest people of each shot, left and right, for a vertical frame split in two halves.
//   halfAspect: width / height of one half in output pixels; srcAspect: source width / height.
// Returns { size: { w, h }, shots: [{ start, end, pair, people, left: { x, y }, right: { x, y } }], hasPair, maxPeople }
// with times relative to the clip start; size and x/y (the window's top-left corner) are fractions of
// the source. The window size is one per clip, because FFmpeg's crop can't resize mid-stream.
// Inside a shot each window holds still on the median face: seated people barely move, and a still
// frame reads better than one chasing detection noise. A shot without two people keeps the windows
// of the nearest shot that has them (or the two halves of the frame, if none does).
function pairTrack(det, clipStart, clipEnd, halfAspect, srcAspect) {
  const rel = (t) => Math.round((t - clipStart) * 1000) / 1000;
  const shots = shotsOf(clipStart, clipEnd, det.cuts).map((shot) => {
    const samples = det.samples.filter((s) => s.t >= shot.start + 0.1 && s.t < shot.end - 0.05);
    const people = peopleOf(samples);
    const two = people.slice(0, 2).sort((a, b) => a.cx - b.cx);
    return { start: rel(shot.start), end: rel(shot.end), people: people.length, pair: two.length === 2 ? two : null };
  });
  const paired = shots.map((s, i) => i).filter((i) => shots[i].pair);

  // Window size: from the bigger face of the pair, but never wider than the gap between the two
  // faces (so each half shows one person) nor bigger than the frame. Over the shots, the median
  // weighted by duration: the shots that fill most of the clip set the zoom.
  let h = 1;
  if (paired.length) {
    const longest = (f) => {
      const xs = paired.map((i) => ({ v: f(shots[i].pair), d: shots[i].end - shots[i].start })).sort((a, b) => a.v - b.v);
      const total = xs.reduce((s, x) => s + x.d, 0);
      let acc = 0;
      return xs.find((x) => (acc += x.d) >= total / 2).v;
    };
    h = longest(([a, b]) => Math.max(a.h, b.h)) * FACE_ZOOM;
    h = Math.min(h, (longest(([a, b]) => b.cx - a.cx) * srcAspect) / halfAspect);
  }
  h = Math.min(1, h, srcAspect / halfAspect);
  const w = (h * halfAspect) / srcAspect;
  const r = (v) => Math.round(v * 10000) / 10000;
  const place = (p) => ({ x: r(Math.min(1 - w, Math.max(0, p.cx - w / 2))), y: r(Math.min(1 - h, Math.max(0, p.cy - FACE_Y * h))) });
  const halves = [{ cx: 0.25, cy: 0.5 }, { cx: 0.75, cy: 0.5 }];

  const out = shots.map((s, i) => {
    const near = paired.length ? paired.reduce((a, b) => (Math.abs(b - i) < Math.abs(a - i) ? b : a)) : -1;
    const [l, rt] = s.pair ?? (near >= 0 ? shots[near].pair : halves);
    return { start: s.start, end: s.end, pair: !!s.pair, people: s.people, left: place(l), right: place(rt) };
  });
  return { size: { w: r(w), h: r(h) }, shots: out, hasPair: paired.length > 0, maxPeople: Math.max(0, ...shots.map((s) => s.people)) };
}

// One coordinate of one window of a pair track as a step track, for focusAt() and trackExpr().
function pairAxis(pair, side, axis) {
  return { shots: pair.shots.map((s) => ({ start: s.start, end: s.end, points: [[s.start, s[side][axis]]] })) };
}

// Everything the "Duas pessoas" mode needs for one clip (aspect: one of media.ASPECTS).
async function pairClip(file, info, clip, aspect, onProgress, signal) {
  const det = await detectRange(file, info, clip.start, clip.end, onProgress, signal);
  return pairTrack(det, clip.start, clip.end, aspect.w / halfHeights(aspect.h)[0], info.width / info.height);
}

// Crop width as a fraction of the source width for a target aspect ratio.
// The crop only moves sideways: a crop as wide as the video leaves nothing to follow.
function fullWidth(cropW) { return cropW >= 1; }

function cropWidth(info, ratio) {
  return Math.min(1, (info.height * ratio) / info.width);
}

// Everything the "follow the face" mode needs for one clip.
async function trackClip(file, info, clip, ratio, onProgress, signal) {
  const det = await detectRange(file, info, clip.start, clip.end, onProgress, signal);
  return followTrack(det, clip.start, clip.end, cropWidth(info, ratio));
}

module.exports = {
  detectRange, detectFrame, contentBox, shotsOf, faceGroups, followTrack, focusAt, trackExpr, cropWidth, fullWidth, trackClip,
  peopleOf, pairTrack, pairAxis, halfHeights, pairClip, FPS,
};
