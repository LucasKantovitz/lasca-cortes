// FFmpeg/FFprobe helpers: probing, highlight detection and clip rendering.
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const paths = require("./paths");
const { canceled } = require("./jobs");

const FFMPEG = process.env.LASCA_FFMPEG || paths.tool("ffmpeg");
const FFPROBE = process.env.LASCA_FFPROBE || paths.tool("ffprobe");
// A tool that isn't there: the installed app brought its own, so only a reinstall brings it back.
const missingTool = (cmd) => new Error(paths.INSTALLED
  ? `${path.basename(cmd)} não está na pasta da Lasca. Instale a Lasca de novo.`
  : `${cmd} não encontrado. Instale o FFmpeg e deixe-o no PATH.`);

// Stops a process and what it started: yt-dlp runs FFmpeg for live streams and merges, and an FFmpeg
// left behind keeps writing the file and holds the pipes, so the run would never end.
function killTree(child) {
  if (process.platform !== "win32" || !child.pid) return child.kill("SIGKILL");
  spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" })
    .on("error", () => child.kill("SIGKILL"))
    .on("exit", () => child.kill("SIGKILL"));
}

// Every process `run` started that is still running, so the app can stop them all when it quits: the
// timeouts and cancel signals live in this process and die with it, and a child left behind keeps what
// it inherited (once, a `yt-dlp --version` that hung kept the test window's DevTools port for an hour).
const running = new Set();
function killAll() {
  for (const child of running) {
    if (process.platform === "win32" && child.pid) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    else child.kill("SIGKILL");
  }
  running.clear();
}

function run(cmd, args, { onStdoutLine, onStderrLine, signal, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, env });
    running.add(child);
    child.on("exit", () => running.delete(child));
    let out = "";
    let err = "";
    const lineReader = (cb, sink) => {
      let buf = "";
      return (chunk) => {
        const text = chunk.toString();
        sink(text);
        if (!cb) return;
        buf += text;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        lines.forEach(cb);
      };
    };
    child.stdout.on("data", lineReader(onStdoutLine, (t) => { if (!onStdoutLine) out += t; }));
    child.stderr.on("data", lineReader(onStderrLine, (t) => { err = (err + t).slice(-8000); }));
    if (signal) signal.addEventListener("abort", () => killTree(child), { once: true });
    child.on("error", (e) => {
      if (e.code === "ENOENT") reject(missingTool(cmd));
      else reject(e);
    });
    child.on("close", (code) => {
      if (signal?.aborted) reject(canceled());
      else if (code === 0) resolve(out);
      else reject(new Error(err.trim().split(/\r?\n/).slice(-3).join("\n") || `${cmd} saiu com código ${code}`));
    });
  });
}

// Captions and "Transcrever" need FFmpeg's whisper filter, which some builds leave out (yt-dlp's
// winget FFmpeg is built with --disable-whisper). LASCA_FFMPEG_FILTERS reads the filter list from a
// file instead of asking FFmpeg, so the checks can try both cases on any PC.
const NO_WHISPER = "O FFmpeg deste computador não tem o filtro whisper, então gerar legendas e transcrever não funcionam (a busca local, o enquadramento e a exportação funcionam). Para resolver, instale um FFmpeg com o filtro, por exemplo com winget install Gyan.FFmpeg, deixe-o primeiro no PATH e abra a Lasca de novo.";
const hasWhisperFilter = (filters) => /^\s*\S+\s+whisper\s/m.test(filters);
let whisperCheck = null;
function whisperReady() {
  whisperCheck ??= (process.env.LASCA_FFMPEG_FILTERS
    ? fs.promises.readFile(process.env.LASCA_FFMPEG_FILTERS, "utf8")
    : run(FFMPEG, ["-hide_banner", "-filters"])
  ).then(hasWhisperFilter, (e) => { whisperCheck = null; throw e; });
  return whisperCheck;
}

async function checkTools() {
  try {
    const v = await run(FFMPEG, ["-hide_banner", "-version"]);
    await run(FFPROBE, ["-hide_banner", "-version"]);
    const whisper = await whisperReady();
    return { ok: true, version: v.split(/\r?\n/)[0], whisper, ...(whisper ? {} : { warning: NO_WHISPER }) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function probe(file) {
  const json = await run(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
  const data = JSON.parse(json);
  const video = data.streams.find((s) => s.codec_type === "video");
  const audio = data.streams.find((s) => s.codec_type === "audio");
  return {
    path: file,
    name: path.basename(file),
    duration: Number(data.format.duration) || 0,
    size: Number(data.format.size) || 0,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    hasAudio: Boolean(audio),
  };
}

// One loudness value (dBFS RMS) per second of audio.
async function loudnessPerSecond(file, duration, onProgress, signal) {
  const values = [];
  let current = -1;
  await run(
    FFMPEG,
    [
      "-hide_banner", "-nostats", "-i", file, "-vn",
      "-af", "aresample=8000,asetnsamples=n=8000:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-",
      "-f", "null", "-",
    ],
    {
      signal,
      onStdoutLine: (line) => {
        const t = line.match(/pts_time:([\d.]+)/);
        if (t) {
          current = Math.floor(Number(t[1]));
          if (duration) onProgress?.(Math.min(1, current / duration));
          return;
        }
        const v = line.match(/RMS_level=(-?[\d.]+|-inf)/);
        if (v && current >= 0) values[current] = v[1] === "-inf" ? -90 : Math.max(-90, Number(v[1]));
      },
    },
  );
  for (let i = 0; i < values.length; i++) if (values[i] === undefined) values[i] = -90;
  return values;
}

// Approximate scene cuts, sampled on keyframes only to stay fast on long videos.
async function sceneCuts(file, duration, onProgress, signal) {
  const cuts = [];
  await run(
    FFMPEG,
    [
      "-hide_banner", "-nostats", "-skip_frame", "nokey", "-i", file, "-an",
      "-vf", "scale=160:-2,select='gt(scene,0.3)',metadata=print:file=-",
      "-f", "null", "-",
    ],
    {
      signal,
      onStdoutLine: (line) => {
        const t = line.match(/pts_time:([\d.]+)/);
        if (t) {
          cuts.push(Number(t[1]));
          if (duration) onProgress?.(Math.min(1, Number(t[1]) / duration));
        }
      },
    },
  );
  return cuts;
}

// Loudness per second and scene cuts: what the local search (renderer/moments.js) and the timeline read.
async function analyze(file, duration, opts, onProgress, signal) {
  const loudness = await loudnessPerSecond(file, duration, (p) => onProgress({ stage: "Ouvindo o áudio", progress: p * 0.6 }), signal);
  let cuts = [];
  if (opts.useScenes) {
    try {
      cuts = await sceneCuts(file, duration, (p) => onProgress({ stage: "Procurando cortes de cena", progress: 0.6 + p * 0.4 }), signal);
    } catch (e) {
      if (signal?.aborted) throw e;
    }
  }
  onProgress({ stage: "Pontuando trechos", progress: 1 });
  return { loudness, cuts };
}

// ---- Rendering ----

const shared = require("../renderer/shared");
const { ASPECTS } = shared;

// Escapes a path for use as a filter option value (drive colon and backslashes).
function filterPath(p) {
  return p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function parseSrtTime(t) {
  const m = t.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : 0;
}

function formatSrtTime(s) {
  const ms = Math.max(0, Math.round(s * 1000));
  const p = (v, l = 2) => String(v).padStart(l, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

// Cues ({ start, end, text }, seconds) as the text of an .srt file.
function cuesToSrt(cues) {
  return cues.map((q, i) => `${i + 1}\n${formatSrtTime(q.start)} --> ${formatSrtTime(q.end)}\n${q.text}\n`).join("\n");
}

// Keeps the subtitle cues inside [start, end] and shifts them to start at zero.
// With maxWords, long cues become short bursts (shared.captionBursts, also used by the preview).
function sliceSrt(srtText, start, end, maxWords = 0) {
  const blocks = srtText.replace(/^﻿/, "").replace(/\r/g, "").split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split("\n").filter(Boolean);
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) continue;
    const [a, b] = lines[timeIdx].split("-->").map(parseSrtTime);
    const text = lines.slice(timeIdx + 1).join(maxWords ? " " : "\n");
    cues.push(...shared.captionBursts({ a, b, text }, maxWords));
  }
  const out = [];
  for (const { a, b, text } of cues) {
    if (b <= start || a >= end) continue;
    out.push(`${out.length + 1}\n${formatSrtTime(Math.max(a, start) - start)} --> ${formatSrtTime(Math.min(b, end) - start)}\n${text}`);
  }
  return out.join("\n\n") + "\n";
}

// "Palavra por palavra" for [start, end] as .srt text, shifted to start at zero: one caption per
// highlighted word (shared.wordEvents, also used by the preview), the word in a <font color> tag,
// which the subtitles filter turns into a colour change.
function wordSrt(cues, start, end) {
  const out = [];
  for (const { a, b, words, on } of shared.wordEvents(shared.wordGroups(cues))) {
    if (b <= start || a >= end) continue;
    const text = words.map((w, i) => (i === on ? `<font color="${shared.WORD_HIGHLIGHT}">${w}</font>` : w)).join(" ");
    out.push(`${out.length + 1}\n${formatSrtTime(Math.max(a, start) - start)} --> ${formatSrtTime(Math.min(b, end) - start)}\n${text}`);
  }
  return out.join("\n\n") + "\n";
}

// A clip's captions as .srt text, shifted to its start. With a hook, only what the hook says
// (shared.cuesInHook); a caption file has no word timing and stays as it is.
const shortStyle = (settings) => settings.captionStyle !== "frases";
function clipCaptions(settings, { start, end }, hook = null) {
  // The automatic transcript comes as cues, with the user's corrections already in; a file as a path.
  const cues = hook && Array.isArray(settings.cues) ? shared.cuesInHook(settings.cues, hook) : settings.cues;
  // "Palavra por palavra" looks like "Curtas"; without word timing (a file, an old transcript) it is "Curtas".
  if (shared.wordsApply(settings.captionStyle, settings.cues)) return wordSrt(cues, start, end);
  const srtText = Array.isArray(cues) ? cuesToSrt(cues)
    : settings.srtPath && fs.existsSync(settings.srtPath) ? fs.readFileSync(settings.srtPath, "utf8") : "";
  return srtText ? sliceSrt(srtText, start, end, shortStyle(settings) ? shared.SHORT_CAPTION_WORDS : 0) : "";
}

function findFont() {
  const dir = process.platform === "win32" ? "C:\\Windows\\Fonts" : "/usr/share/fonts";
  for (const f of ["segoeuib.ttf", "arialbd.ttf", "segoeui.ttf", "arial.ttf"]) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// "Duas pessoas": the frame is two crops of the source stacked, left person on top unless swapped
// (pair: faces.pairTrack()), with a thin dark seam between them. One graph with one input and one
// output, so it still fits in -vf.
function pairFilters(pair, swap, aspect) {
  const faces = require("./faces");
  const heights = shared.halfHeights(aspect.h);
  const sides = swap ? ["right", "left"] : ["left", "right"];
  const half = (side, h, label) =>
    `crop=w='2*trunc(iw*${pair.size.w}/2)':h='2*trunc(ih*${pair.size.h}/2)':` +
    `x='iw*(${faces.trackExpr(faces.pairAxis(pair, side, "x"))})':y='ih*(${faces.trackExpr(faces.pairAxis(pair, side, "y"))})',` +
    `scale=${aspect.w}:${h}:flags=lanczos,setsar=1[${label}]`;
  const seam = shared.seamHeight(aspect.h);
  return [
    `split[a][b];[a]${half(sides[0], heights[0], "top")};[b]${half(sides[1], heights[1], "bottom")};[top][bottom]vstack`,
    `drawbox=x=0:y=${heights[0] - seam / 2}:w=iw:h=${seam}:color=0x0b0b0e@0.9:t=fill`,
  ];
}

// Ticket 47: every clip comes out at the loudness Reels and Shorts expect (-14 LUFS integrated, true peak
// at most -1 dBTP), whatever the source's. The clip's own sound is measured first, then a fixed gain is
// applied, so the volume doesn't "pump" along the clip; a limiter at 4x the sample rate (true peak)
// only catches the peaks the gain pushes over the ceiling (speech at -14 LUFS peaks near 0 dBTP, so
// loudnorm's linear mode would fall back to its dynamic one on most podcasts). The ceiling sits under
// -1 because the AAC encoder overshoots the peaks a little.
const LOUDNESS = { target: -14, ceiling: -1.5, maxGain: 24, silence: -70 };
// The gain in dB for a clip measured at `integrated` LUFS: none for silence (ebur128 reports -70 there)
// or an unreadable measure, and at most maxGain up, so a nearly silent clip isn't blown into noise.
function loudnessGain(integrated) {
  if (!Number.isFinite(integrated) || integrated <= LOUDNESS.silence) return 0;
  return Math.min(LOUDNESS.maxGain, LOUDNESS.target - integrated);
}
// The filters that apply the gain: in float (an s16 sound would clip at the volume filter, before the
// limiter), with the limiter's delay compensated, back to 48 kHz for the encoder.
const loudnessFilters = (gain) => [
  "aresample=192000", "aformat=sample_fmts=fltp", `volume=${gain.toFixed(2)}dB`,
  `alimiter=limit=${LOUDNESS.ceiling}dB:level=false:attack=1:release=50:latency=true`, "aresample=48000",
].join(",");
// The integrated loudness ebur128 prints in its summary, at the end of FFmpeg's log.
const integratedLoudness = (log) => Number([...log.matchAll(/^\s*I:\s+(\S+) LUFS/gm)].at(-1)?.[1]);

async function renderClip(job, onProgress, signal) {
  const { source, clip, settings, outputPath } = job;
  const aspect = ASPECTS[settings.aspect] ?? ASPECTS["9:16"];
  const duration = clip.end - clip.start;
  // "Follow the face" passes a track (see faces.js) and the crop moves with time; manual is a fixed focus.
  const focus = clip.track ? `(${require("./faces").trackExpr(clip.track)})` : Math.min(1, Math.max(0, clip.focus ?? 0.5));
  // A source with no sound has nothing to measure (FFmpeg would have no stream to write).
  const { hasAudio } = await probe(source);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lasca-"));

  const framing = clip.pair ? pairFilters(clip.pair, clip.swap, aspect) : [
    `crop=w='min(iw,ih*${aspect.ratio})':h='min(ih,iw/${aspect.ratio})':x='(iw-ow)*${focus}':y='(ih-oh)/2'`,
    `scale=${aspect.w}:${aspect.h}:flags=lanczos`,
    "setsar=1",
  ];

  const short = shortStyle(settings);
  // The subtitles filter for one .srt text; none on a file with no cues (it would fail), e.g. a clip
  // with no speech in it.
  const subtitles = (sliced, name) => {
    if (!sliced.includes("-->")) return [];
    const srt = path.join(temp, name);
    fs.writeFileSync(srt, sliced, "utf8");
    // libass sizes are relative to a 288-line canvas; short bursts get bigger, centred text.
    const size = short ? (aspect.ratio < 1 ? 20 : 24) : (aspect.ratio < 1 ? 14 : 18);
    // With two people stacked, the caption sits on the seam (Alignment=10: middle centre in the SSA
    // numbering force_style uses), between the faces instead of over the lower one.
    const place = clip.pair ? "Alignment=10,MarginV=0" : `Alignment=2,MarginV=${Math.round(288 * (short ? 0.28 : 0.08))}`;
    const style = short
      ? `FontName=Segoe UI Black,Bold=1,FontSize=${size},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2.5,Shadow=1,${place}`
      : `FontName=Segoe UI,Bold=1,FontSize=${size},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=0,${place}`;
    return [`subtitles='${filterPath(srt)}':force_style='${style}'`];
  };

  const title = (clip.title || "").trim();
  const font = findFont();
  const titling = [];
  if (title && font) {
    const textFile = path.join(temp, "titulo.txt");
    fs.writeFileSync(textFile, title, "utf8");
    const fontSize = Math.round(aspect.w * 0.055);
    titling.push(
      `drawtext=fontfile='${filterPath(font)}':textfile='${filterPath(textFile)}':fontsize=${fontSize}:fontcolor=white:` +
      `box=1:boxcolor=0x111111@0.72:boxborderw=${Math.round(fontSize * 0.45)}:x=(w-text_w)/2:y=h*0.11`,
    );
  }
  const chain = (name, hook) => [...framing, ...subtitles(clipCaptions(settings, clip, hook), name), ...titling];
  const filters = chain("legenda.srt");

  const video = ["-c:v", "libx264", "-preset", settings.quality === "alta" ? "medium" : "veryfast",
    "-crf", settings.quality === "alta" ? "18" : "21", "-pix_fmt", "yuv420p"];
  const audio = ["-c:a", "aac", "-b:a", "160k"];
  // The fades of one piece's sound, over its len seconds (shared.exportPieces).
  const fades = ({ fadeIn, fadeOut }, len) => [
    ...(fadeIn ? [`afade=t=in:d=${fadeIn.toFixed(3)}`] : []),
    `afade=t=out:st=${(len - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`,
  ].join(",");
  // One pass, or the hook and each part that stays of the clip (ticket 46 decides which, in shared.js).
  const { onePass, pieces } = shared.exportPieces(clip);
  const length = pieces.reduce((s, p) => s + p.end - p.start, 0);
  // Progress is the share of the clip's work done, counted in seconds of the clip: rendering one second
  // counts 1, measuring its sound counts MEASURE (sound only, many times faster). The measuring shows
  // as a stage of its own.
  const MEASURE = 0.05;
  const measureWork = hasAudio ? length * MEASURE : 0;
  const total = length + measureWork;
  // One FFmpeg step over `seconds` of what it reads, its progress counted from `done`.
  const step = (args, out, seconds, done, { weight = 1, stage, onStderrLine } = {}) => run(FFMPEG, [
    "-hide_banner", "-y", "-nostats", ...args, "-progress", "pipe:1", out,
  ], {
    signal,
    onStderrLine,
    onStdoutLine: (line) => {
      const m = line.match(/^out_time_(?:ms|us)=(\d+)/);
      if (!m) return;
      const read = Math.min(seconds, Number(m[1]) / 1e6);
      onProgress(Math.min(1, (done + read * weight) / total), stage && { stage, stageProgress: read / seconds });
    },
  });
  // [from, from + seconds] of the source.
  const span = (from, seconds) => ["-ss", from.toFixed(3), "-t", seconds.toFixed(3), "-i", source];
  // The gain that brings the clip's sound, read by `input` through the filters `af`, to the target.
  const gainOf = async (input, af, done) => {
    let log = "";
    await step([...input, "-vn", "-af", [af, "ebur128=framelog=quiet"].filter(Boolean).join(","), "-f", "null"], "-", length, done,
      { weight: MEASURE, stage: "Medindo o volume", onStderrLine: (l) => { log += `${l}\n`; } });
    return loudnessGain(integratedLoudness(log));
  };
  try {
    if (onePass) {
      let af = fades(pieces[0], duration);
      if (hasAudio) af += `,${loudnessFilters(await gainOf(span(clip.start, duration), af, 0))}`;
      await step([...span(clip.start, duration), "-vf", filters.join(","), "-af", af, ...video, ...audio, "-movflags", "+faststart"], outputPath, duration, measureWork);
    } else {
      // "Gancho no início" and "Tirar trecho": every piece's frames are stamped with their time inside
      // the clip (at), so the crop path, the captions and the title, all timed from the clip start, show
      // what they show there. Each piece is rendered with uncompressed audio (no encoder padding at the
      // seam), with its fades, then they are joined without re-encoding the picture; the joined sound,
      // as it comes out, is what is measured, and the gain is applied while joining. The hook has
      // captions of its own, so they show nothing it doesn't say (ticket 37).
      const vf = (shift, list) => [`setpts=PTS-STARTPTS+${shift.toFixed(3)}/TB`, ...list, "setpts=PTS-STARTPTS"].join(",");
      const parts = [];
      let done = 0;
      for (const [i, p] of pieces.entries()) {
        const len = p.end - p.start;
        const out = path.join(temp, `parte-${i}.mkv`);
        const pieceFilters = p.hook ? chain("legenda-gancho.srt", { start: p.start, end: p.end }) : filters;
        await step([...span(p.start, len), "-vf", vf(p.at, pieceFilters), "-af", fades(p, len), ...video, "-c:a", "pcm_s16le"], out, len, done);
        parts.push(out);
        done += len;
      }
      const list = path.join(temp, "partes.txt");
      fs.writeFileSync(list, parts.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
      const joined = ["-f", "concat", "-safe", "0", "-i", list];
      const gain = hasAudio ? ["-af", loudnessFilters(await gainOf(joined, "", done))] : [];
      await run(FFMPEG, ["-hide_banner", "-y", "-nostats", ...joined, "-c:v", "copy", ...gain, ...audio, "-movflags", "+faststart", outputPath], { signal });
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  onProgress(1);
  return outputPath;
}

// Small JPEG thumbnail of one frame, returned as a data URL.
async function thumbnail(file, time) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lasca-thumb-"));
  const out = path.join(temp, "t.jpg");
  try {
    await run(FFMPEG, ["-hide_banner", "-y", "-ss", String(time), "-i", file, "-frames:v", "1", "-vf", "scale=320:-2", "-q:v", "5", out]);
    return "data:image/jpeg;base64," + fs.readFileSync(out).toString("base64");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

module.exports = { missingTool, checkTools, whisperReady, hasWhisperFilter, NO_WHISPER, probe, analyze, renderClip, pairFilters, thumbnail, ASPECTS, run, killAll, filterPath, FFMPEG, formatSrtTime, cuesToSrt, __test: { sliceSrt, wordSrt, clipCaptions, LOUDNESS, loudnessGain, loudnessFilters, integratedLoudness } };
