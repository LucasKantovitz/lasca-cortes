// Transcribes a video with local Whisper and renders a captioned clip.
//   node scripts/whisper-test.js <video> <outDir> [model] [language]
const fs = require("node:fs");
const path = require("node:path");
const media = require("../src/media");
const whisper = require("../src/whisper");

(async () => {
  const [src, outDir, model = "base", language = "pt"] = process.argv.slice(2);
  const info = await media.probe(src);
  let last = "";
  const t0 = Date.now();
  const res = await whisper.transcribe(src, info.duration, { model, language }, (p) => {
    const line = `${p.stage} ${Math.round(p.progress * 100)}%`;
    if (line !== last && Math.round(p.progress * 100) % 20 === 0) console.log(line);
    last = line;
  });
  console.log(`transcrito em ${((Date.now() - t0) / 1000).toFixed(1)} s, cache: ${res.cached}, falas: ${res.cues.length}`);
  res.cues.slice(0, 6).forEach((c) => console.log(`  [${c.start.toFixed(1)}-${c.end.toFixed(1)}] ${c.text}`));

  const out = path.join(outDir, "corte-legendado.mp4");
  await media.renderClip({
    source: src,
    clip: { start: 0, end: Math.min(20, info.duration), title: "", focus: 0.5 },
    settings: { aspect: "9:16", quality: "rapida", srtPath: res.srtPath, captionStyle: "curtas" },
    outputPath: out,
  }, () => {});
  for (const t of [3, 8]) {
    const img = await media.thumbnail(out, t);
    fs.writeFileSync(path.join(outDir, `legenda-${t}s.jpg`), Buffer.from(img.split(",")[1], "base64"));
  }
  console.log("ok ->", out);
})().catch((e) => { console.error("FALHOU:", e.message); process.exit(1); });
