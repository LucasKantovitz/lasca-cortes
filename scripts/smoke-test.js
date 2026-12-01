// End-to-end check of the media pipeline without the UI:
// builds a synthetic video with loud bursts, finds highlights and renders one clip.
//   node scripts/smoke-test.js
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Inside the app folder, not the system Temp: from the Claude desktop shell, Temp is redirected.
fs.mkdirSync(path.join(__dirname, "..", "cache"), { recursive: true });
const dir = fs.mkdtempSync(path.join(__dirname, "..", "cache", "smoke-"));
process.on("exit", () => { if (!process.env.LASCA_KEEP_SMOKE) fs.rmSync(dir, { recursive: true, force: true }); });
// The face and speech caches go to this run's folder, deleted with it: src/paths.js reads this when
// src/media.js is first required, so it is set before.
process.env.LASCA_CACHE_DIR = path.join(dir, "cache");
const media = require("../src/media");
const moments = require("../renderer/moments");

(async () => {
  const src = path.join(dir, "fonte.mp4");
  const srt = path.join(dir, "legenda.srt");

  // 120 s: quiet tone with loud stretches of different lengths (15 s, 10 s, 36 s).
  const vol = "if(between(t,20,35)+between(t,50,60)+between(t,75,111),0.9,0.05)";
  const r = spawnSync("ffmpeg", [
    "-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=120",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=120",
    "-af", `volume='${vol}':eval=frame`, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", src,
  ]);
  if (r.status !== 0) throw new Error(r.stderr.toString().slice(-500));
  fs.writeFileSync(srt, "1\n00:00:41,000 --> 00:00:44,000\nOlá, isto é um teste\n\n2\n00:00:50,000 --> 00:00:53,000\nSegunda legenda\n");

  console.log("tools:", await media.checkTools());
  const info = await media.probe(src);
  console.log("probe:", info.width, info.height, info.duration.toFixed(1), "audio:", info.hasAudio);

  const range = { minLength: 12, maxLength: 30 };
  const res = await media.analyze(src, info.duration, { ...range, count: 5, useScenes: true }, () => {});
  console.log("seconds of loudness:", res.loudness.length, "scene cuts:", res.cuts.length);
  // No speech: the local search picks by the sound alone.
  res.highlights = moments.pick(res.loudness, res.cuts, { ...range, count: 5 });
  console.log("highlights:", res.highlights.map((h) => `${h.start}-${h.end} [${h.end - h.start}s] (${h.score.toFixed(2)})`).join(", "));
  const bad = res.highlights.filter((h, i) =>
    h.end - h.start < range.minLength || h.end - h.start > range.maxLength || (i > 0 && h.start < res.highlights[i - 1].end));
  if (bad.length) throw new Error(`cortes fora da faixa ou sobrepostos: ${JSON.stringify(bad)}`);
  const lengths = new Set(res.highlights.map((h) => h.end - h.start));
  if (res.highlights.length > 1 && lengths.size === 1) throw new Error("todas as durações ficaram iguais");

  const out = path.join(dir, "corte.mp4");
  await media.renderClip({
    source: src,
    clip: { start: res.highlights[0].start, end: res.highlights[0].end, title: "Momento de teste: ação!", focus: 0.3 },
    settings: { aspect: "9:16", quality: "rapida", srtPath: srt },
    outputPath: out,
  }, () => {});
  const outInfo = await media.probe(out);
  console.log("render:", outInfo.width, "x", outInfo.height, outInfo.duration.toFixed(1), "s ->", out);
  // Ticket 30: the sound fades out over the last 0.3 s, so the clip never stops dead.
  const volumes = await Promise.all([outInfo.duration - 0.6, outInfo.duration - 0.08].map((from) => new Promise((resolve, reject) => {
    let text = "";
    media.run(media.FFMPEG, ["-hide_banner", "-nostats", "-ss", from.toFixed(3), "-t", "0.06", "-i", out, "-af", "volumedetect", "-vn", "-f", "null", "-"], { onStderrLine: (l) => { text += `${l}\n`; } })
      .then(() => resolve(Number(text.match(/mean_volume: (-?[\d.]+) dB/)?.[1] ?? -Infinity)), reject);
  })));
  console.log(`fim: ${volumes[0].toFixed(1)} dB a 0,6 s do fim, ${volumes[1].toFixed(1)} dB nos últimos 0,08 s`);
  if (!(volumes[1] < volumes[0] - 6)) throw new Error("o som não baixa no fim do corte");

  // "Seguir o rosto": the detector runs (the synthetic video has no faces, so the crop stays centred),
  // and FFmpeg accepts a crop that moves and jumps.
  const faces = require("../src/faces");
  const noFace = await faces.trackClip(src, info, { start: 40, end: 46 }, 9 / 16);
  console.log("faces:", JSON.stringify(noFace));
  if (noFace.hasFace) throw new Error("rosto encontrado num vídeo sem rostos");
  const moving = path.join(dir, "corte-rosto.mp4");
  await media.renderClip({
    source: src,
    clip: { start: 40, end: 46, track: { hasFace: true, shots: [
      { start: 0, end: 3, face: true, points: [[0, 0.1], [3, 0.6]] },
      { start: 3, end: 6, face: true, points: [[3, 0.9]] },
    ] } },
    settings: { aspect: "9:16", quality: "rapida" },
    outputPath: moving,
  }, () => {});
  const movingInfo = await media.probe(moving);
  console.log("render (seguindo o rosto):", movingInfo.width, "x", movingInfo.height, movingInfo.duration.toFixed(1), "s");
  if (movingInfo.height !== 1920 || Math.abs(movingInfo.duration - 6) > 0.2) throw new Error("render com recorte móvel falhou");

  // "Quem fala": the speaker model runs end to end (FFmpeg frames and audio → face crops and MFCC →
  // Light-ASD) on two made-up seated "people" of the synthetic video, and its track renders.
  const speakers = require("../src/speakers");
  const seat = (cx) => [cx - 0.05, 0.3, 0.1, 0.18, 0.99];
  const fakeDet = { samples: Array.from({ length: 24 }, (_, k) => ({ t: 40 + k / 4, faces: [seat(0.3), seat(0.7)] })), cuts: [] };
  const t0 = Date.now();
  const [scored] = await speakers.scoreClip(src, info, fakeDet, 40, 46);
  console.log(`quem fala: ${scored.people.length} pessoas, ${scored.bins[0].length} trechos de 0,25 s em ${Date.now() - t0} ms`);
  if (scored.bins.length !== 2 || scored.bins.some((b) => b.length !== 24 || b.some((v) => typeof v !== "number" || !Number.isFinite(v)))) {
    throw new Error("o modelo de quem fala não pontuou todos os trechos");
  }
  const talk = path.join(dir, "corte-fala.mp4");
  await media.renderClip({
    source: src,
    clip: { start: 40, end: 46, track: speakers.speakerTrack(fakeDet, [scored], 40, 46, faces.cropWidth(info, 9 / 16)) },
    settings: { aspect: "9:16", quality: "rapida" },
    outputPath: talk,
  }, () => {});
  if (Math.abs((await media.probe(talk)).duration - 6) > 0.2) throw new Error("render de quem fala falhou");

  // "Duas pessoas": two crops stacked with a seam, windows that jump at a cut, swapped, with title and
  // captions on top; also in 4:5, whose halves aren't equal.
  const pair = faces.pairTrack({ samples: [], cuts: [43] }, 40, 46, 1080 / 960, info.width / info.height);
  pair.shots[1].left = { x: 0.1, y: 0 };
  for (const aspect of ["9:16", "4:5"]) {
    const stacked = path.join(dir, `corte-duas-${aspect.replace(":", "x")}.mp4`);
    await media.renderClip({
      source: src,
      clip: { start: 40, end: 46, title: "Duas pessoas", pair, swap: true },
      settings: { aspect, quality: "rapida", srtPath: srt },
      outputPath: stacked,
    }, () => {});
    const stackedInfo = await media.probe(stacked);
    console.log(`render (duas pessoas, ${aspect}):`, stackedInfo.width, "x", stackedInfo.height, stackedInfo.duration.toFixed(1), "s");
    if (stackedInfo.height !== media.ASPECTS[aspect].h || Math.abs(stackedInfo.duration - 6) > 0.2) throw new Error("render com duas pessoas falhou");
  }

  // "Palavra por palavra": the loudness read from the file finds the loud stretch (50–60 s) inside a
  // cue around it, and the export colours one word in each frame: pixels white in "Curtas" (same
  // three words, same place) that are yellow in "Palavra por palavra".
  const words = require("../src/words");
  const speech = words.speechOf(await words.loudness(src), 49.7, 60.3);
  console.log("palavra por palavra: fala em", JSON.stringify(speech));
  if (speech.length !== 1 || Math.abs(speech[0][0] - 50) > 0.03 || Math.abs(speech[0][1] - 60) > 0.03) throw new Error("trecho de fala fora do lugar");
  const cue = { start: 49.7, end: 60.3, text: "Lasca marca palavras", speech };
  const frame = async (style) => {
    const file = path.join(dir, `corte-${style}.mp4`);
    await media.renderClip({ source: src, clip: { start: 50, end: 56 }, settings: { aspect: "9:16", quality: "rapida", captionStyle: style, cues: [cue] }, outputPath: file }, () => {});
    return spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", "3", "-i", file, "-frames:v", "1", "-vf", "scale=270:480", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]).stdout;
  };
  const lit = await frame("palavras"), plain = await frame("curtas");
  let white = 0, turned = 0;
  for (let i = 0; i < plain.length; i += 3) {
    if (!(plain[i] > 230 && plain[i + 1] > 230 && plain[i + 2] > 230)) continue;
    white++;
    if (lit[i] > 215 && lit[i + 1] > 175 && lit[i + 1] < 235 && lit[i + 2] < 140 && lit[i] - lit[i + 2] > 90) turned++;
  }
  console.log(`palavra por palavra: ${turned} de ${white} pixels brancos da legenda ficaram amarelos`);
  if (turned < 50 || turned > white * 0.7) throw new Error("a palavra dita não ficou em destaque na exportação");

  // A clip recorded in pieces ("Gancho no início" and "Tirar trecho"; which pieces, and every edge case,
  // is LascaShared.exportPieces, checked in unit-check.js). A source whose tone rises steadily (300 Hz +
  // 20 Hz per second), so the pitch tells which moment of the source is playing. Clip 8–20 s without
  // 11–15 s, with the hook 16–18 s: 2 s of hook + 3 s + 5 s out; each piece from its own place in the
  // source, no click at any seam, and the hook's moment is the same picture (moving crop, caption, title)
  // as that moment after the removed stretch.
  const toneMkv = path.join(dir, "tom.mkv");
  const tone = spawnSync("ffmpeg", [
    "-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=24",
    "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*(300*t+10*t*t)):s=48000:d=24",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "pcm_s16le", "-shortest", toneMkv,
  ]);
  if (tone.status !== 0) throw new Error(tone.stderr.toString().slice(-500));
  const hookSrt = path.join(dir, "gancho.srt");
  fs.writeFileSync(hookSrt, "1\n00:00:16,500 --> 00:00:17,500\nFrase do gancho\n");
  const audio = require("./lib/audio");
  const diff = (x, y) => x.reduce((s, v, i) => s + Math.abs(v - y[i]), 0) / x.length;
  const cut = path.join(dir, "corte-trecho.mp4");
  await media.renderClip({
    source: toneMkv,
    clip: { start: 8, end: 20, hook: { start: 16, end: 18 }, removed: [{ start: 11, end: 15 }], title: "Trecho", track: { hasFace: true, shots: [{ start: 0, end: 12, face: true, points: [[0, 0], [12, 1]] }] } },
    settings: { aspect: "9:16", quality: "rapida", srtPath: hookSrt },
    outputPath: cut,
  }, () => {});
  const cutInfo = await media.probe(cut);
  console.log("trecho tirado: duração", cutInfo.duration.toFixed(2), "s");
  if (Math.abs(cutInfo.duration - 10) > 0.1) throw new Error("o corte com trecho tirado não tem a duração do que fica");
  const cutSamples = audio.samples(cut);
  const cutPitch = (from, to) => audio.pitch(cutSamples, from, to);
  const [p1, p2, p3] = [cutPitch(0.5, 1.5), cutPitch(3, 4), cutPitch(6, 7)];
  const cutJump = audio.maxJump(cutSamples);
  console.log(`trecho tirado: ${p1.toFixed(0)} Hz no gancho (fonte em 17 s: 640), ${p2.toFixed(0)} Hz antes do trecho (9,5 s: 490), ${p3.toFixed(0)} Hz depois (16,5 s: 630), maior salto ${cutJump.toFixed(3)}`);
  if (Math.abs(p1 - 640) > 15 || Math.abs(p2 - 490) > 15 || Math.abs(p3 - 630) > 15) throw new Error("uma parte do corte com trecho tirado não veio do lugar certo da fonte");
  if (cutJump > 0.12) throw new Error("estalo no áudio numa emenda do trecho tirado");
  const cutPicture = (at) => spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(at), "-i", cut, "-frames:v", "1", "-vf", "scale=270:480", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]).stdout;
  const cutHook = cutPicture(1.0), cutBody = cutPicture(2 + 3 + 2.0), cutOther = cutPicture(2 + 1.0); // 17 s, 17 s, 9 s
  console.log(`trecho tirado: diferença do quadro de 17 s no gancho e no corte ${diff(cutHook, cutBody).toFixed(1)}, contra outro momento ${diff(cutHook, cutOther).toFixed(1)}`);
  if (diff(cutHook, cutBody) > 4 || diff(cutHook, cutOther) < 10) throw new Error("depois do trecho tirado, o quadro não é o daquele momento do corte");

  // Ticket 47: every clip comes out at -14 LUFS (±1) with its true peak at most -1 dBTP, measured on the
  // exported file: from a loud and a quiet source, in one pass and in pieces. The loud source is the
  // 0.5 tone above (about -9 LUFS; the clip in pieces is the one just checked). The quiet one is a soft
  // tone with a short burst every second, about -34 LUFS with peaks 14 dB above it, as in speech, so the
  // gain pushes the bursts over the ceiling and the limiter has to hold them. Silence and a source with
  // no sound export with no error.
  const loudness = async (file) => {
    let log = "";
    await media.run(media.FFMPEG, ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"], { onStderrLine: (l) => { log += `${l}\n`; } });
    const [, i, peak] = log.match(/I:\s+(\S+) LUFS[\s\S]*Peak:\s+(\S+) dBFS/) ?? [];
    return { i: Number(i), peak: Number(peak) };
  };
  const quiet = path.join(dir, "baixo.mkv");
  const quietMade = spawnSync("ffmpeg", [
    "-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=14",
    "-f", "lavfi", "-i", "aevalsrc=0.1*sin(2*PI*220*t)*(0.25+0.75*gt(mod(t\\,1)\\,0.95)):s=48000:d=14",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "pcm_s16le", "-shortest", quiet,
  ]);
  if (quietMade.status !== 0) throw new Error(quietMade.stderr.toString().slice(-500));
  const loudOne = path.join(dir, "corte-alto.mp4"), quietOne = path.join(dir, "corte-baixo.mp4"), quietPieces = path.join(dir, "corte-baixo-pecas.mp4");
  const fast = { aspect: "9:16", quality: "rapida" };
  await media.renderClip({ source: toneMkv, clip: { start: 2, end: 8 }, settings: fast, outputPath: loudOne }, () => {});
  await media.renderClip({ source: quiet, clip: { start: 1, end: 9 }, settings: fast, outputPath: quietOne }, () => {});
  const stages = new Set();
  await media.renderClip({ source: quiet, clip: { start: 1, end: 13, hook: { start: 10, end: 12 }, removed: [{ start: 5, end: 7 }] }, settings: fast, outputPath: quietPieces },
    (p, stage) => { if (stage) stages.add(stage.stage); });
  if (!stages.has("Medindo o volume")) throw new Error("a medição do volume não aparece no progresso");
  const [loudSource, quietSource] = [await loudness(toneMkv), await loudness(quiet)];
  console.log(`volume: fonte alta a ${loudSource.i.toFixed(1)} LUFS, fonte baixa a ${quietSource.i.toFixed(1)} LUFS com pico ${quietSource.peak.toFixed(1)} dBTP`);
  for (const [name, file] of [["alto, passada única", loudOne], ["alto, em peças", cut], ["baixo, passada única", quietOne], ["baixo, em peças", quietPieces]]) {
    const { i, peak } = await loudness(file);
    console.log(`volume (${name}): ${i.toFixed(1)} LUFS, pico ${peak.toFixed(1)} dBTP`);
    if (!(Math.abs(i + 14) <= 1) || !(peak <= -1)) throw new Error(`o corte ${name} não saiu a -14 LUFS com pico até -1 dBTP`);
  }
  for (const [name, input] of [["silêncio", ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]], ["sem áudio", []]]) {
    const file = path.join(dir, `fonte-${name === "silêncio" ? "silencio" : "muda"}.mp4`);
    const silentMade = spawnSync("ffmpeg", ["-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=4", ...input, "-t", "4", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", file]);
    if (silentMade.status !== 0) throw new Error(silentMade.stderr.toString().slice(-500));
    for (const clip of [{ start: 0.2, end: 3.6 }, { start: 0.2, end: 3.6, removed: [{ start: 1, end: 1.5 }] }]) {
      const exported = path.join(dir, "corte-mudo.mp4");
      await media.renderClip({ source: file, clip, settings: fast, outputPath: exported }, () => {});
      const info = await media.probe(exported);
      const level = info.hasAudio ? (await loudness(exported)).i : null;
      console.log(`volume (${name}, ${clip.removed ? "em peças" : "passada única"}): ${info.duration.toFixed(2)} s, ${level === null ? "sem som" : `${level.toFixed(1)} LUFS`}`);
      if (Math.abs(info.duration - (clip.removed ? 2.9 : 3.4)) > 0.1 || (level !== null && level > -60)) throw new Error(`o corte de ${name} não exportou como devia`);
    }
  }

  const thumb = await media.thumbnail(out, 2);
  fs.writeFileSync(path.join(dir, "frame.jpg"), Buffer.from(thumb.split(",")[1], "base64"));
  console.log("frame:", path.join(dir, "frame.jpg"));
})().catch((e) => { console.error("FALHOU:", e.message); process.exit(1); });
