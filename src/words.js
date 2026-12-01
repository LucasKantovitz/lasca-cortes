// Where speech is in each transcript cue, for "Palavra por palavra" captions. FFmpeg's whisper filter
// only gives the time of each cue (and a cue's end runs on through the pause after it), never of a
// word. So the audio is read once more, as loudness every 10 ms, and each cue keeps the stretches where
// someone is actually talking (`speech`). LascaShared.wordTimes() spreads the cue's words over those
// stretches, so a corrected text is timed the same way as Whisper's.
const { spawn } = require("node:child_process");
const { FFMPEG } = require("./media");
const { canceled } = require("./jobs");

const RATE = 16000;
const FRAME = 160; // 10 ms
const FPS = RATE / FRAME;

// Loudness of the whole audio track in dB, one value per 10 ms.
function loudness(file, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ["-hide_banner", "-loglevel", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(RATE), "-f", "s16le", "pipe:1"], { windowsHide: true });
    const out = [];
    let sum = 0, n = 0, rest = Buffer.alloc(0), err = "";
    child.stdout.on("data", (chunk) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = buf.length - (buf.length % 2);
      for (let i = 0; i < whole; i += 2) {
        const v = buf.readInt16LE(i) / 32768;
        sum += v * v;
        if (++n === FRAME) {
          out.push(10 * Math.log10(sum / FRAME + 1e-10));
          sum = 0;
          n = 0;
        }
      }
      rest = buf.subarray(whole);
    });
    child.stderr.on("data", (b) => { err = (err + b).slice(-2000); });
    if (signal) signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
    child.on("error", reject);
    child.on("close", (code) => {
      if (signal?.aborted) reject(canceled());
      else if (code === 0) resolve(Float32Array.from(out));
      else reject(new Error(err.trim() || `ffmpeg saiu com código ${code}`));
    });
  });
}

const percentile = (values, p) => {
  const s = [...values].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

// The stretches of a cue (seconds) louder than its own background: [[a, b], ...], to 10 ms. The
// threshold sits between the quiet and the loud end of the cue and its surroundings, so it follows the
// recording's level. Dips shorter than `bridge` are closed (stops inside a word) and blips shorter
// than `blip` are dropped (clicks, breaths). Whisper's cue edges can miss the pause between two
// sentences by a few tenths of a second, taking the first word of the next one or leaving out its own;
// so each edge moves to the longest pause within `edge` seconds of it, which may be just outside the cue.
function speechOf(db, start, end, { bridge = 0.06, blip = 0.05, edge = 0.5 } = {}) {
  const i0 = Math.max(0, Math.floor((start - edge) * FPS)), i1 = Math.min(db.length, Math.ceil((end + edge) * FPS));
  if (i1 - i0 < 3 || end <= start) return [];
  const around = db.subarray(Math.max(0, i0 - FPS), Math.min(db.length, i1 + FPS));
  const quiet = percentile(around, 0.1), loud = percentile(around, 0.95);
  if (loud - quiet < 6) return [[round(start), round(end)]]; // no contrast to go by: all of it is speech
  const thr = quiet + Math.max(6, 0.3 * (loud - quiet));
  let runs = [];
  for (let i = i0; i < i1; i++) {
    if (db[i] < thr) continue;
    const last = runs[runs.length - 1];
    if (last && i - last[1] <= bridge * FPS) last[1] = i + 1;
    else runs.push([i, i + 1]);
  }
  runs = runs.filter(([a, b]) => b - a >= blip * FPS).map(([a, b]) => [a / FPS, b / FPS]);
  // Pauses: before the first run, between runs, after the last.
  const gaps = [];
  for (let k = 0; k <= runs.length; k++) gaps.push([k ? runs[k - 1][1] : i0 / FPS, k < runs.length ? runs[k][0] : i1 / FPS]);
  const longest = (t) => gaps.filter(([a, b]) => b > t - edge && a < t + edge && b - a >= 0.15).sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]))[0];
  const g0 = longest(start), g1 = longest(end);
  const from = g0 ? g0[1] : start, to = g1 ? g1[0] : end;
  return runs.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b - a >= blip).map(([a, b]) => [round(a), round(b)]);
}
const round = (v) => Math.round(v * 100) / 100;

// Each cue with its `speech` stretches.
const withSpeech = (cues, db) => cues.map((q) => ({ ...q, speech: speechOf(db, q.start, q.end) }));

module.exports = { loudness, speechOf, withSpeech, FPS };
