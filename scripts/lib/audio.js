// Audio of an exported file, for the checks: mono 48 kHz float samples, and the click measure.
const { spawnSync } = require("node:child_process");

const RATE = 48000;

function samples(file) {
  const pcm = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-ac", "1", "-ar", String(RATE), "-f", "f32le", "pipe:1"], { maxBuffer: 1 << 27 }).stdout;
  return new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
}

// Biggest jump between neighbouring samples: a click at a seam. The last 50 ms are left out, because some AAC
// encoders end the stream on a jump, with or without a seam.
function maxJump(s) {
  let jump = 0;
  for (let i = 1; i < s.length - 0.05 * RATE; i++) jump = Math.max(jump, Math.abs(s[i] - s[i - 1]));
  return jump;
}

// The tone's frequency between two moments (s): upward zero crossings per second. The test videos play a
// tone that rises steadily, so it tells which moment of the source is playing.
function pitch(s, from, to) {
  let crossings = 0;
  for (let i = Math.round(from * RATE) + 1; i < Math.round(to * RATE); i++) if (s[i - 1] < 0 && s[i] >= 0) crossings++;
  return crossings / (to - from);
}

module.exports = { RATE, samples, maxJump, pitch };
