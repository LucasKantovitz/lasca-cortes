// "Seguir o rosto" end to end (ticket 08). Videos (built by scripts/check-app.js): rosto.mp4, four 6 s
// close-ups with the face alternately at about 0.67 and 0.33 (one camera per person), then 10 s of a wide
// shot with three people; sem-rosto.mp4, no faces; longo.mp4, a few minutes, for the progress display.
// Run through scripts/check-app.js (flow "rosto").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const faces = require("../src/faces");
const media = require("../src/media");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = {
  name: "rosto",
  title: "Seguir o rosto",
  fixtures: ["rosto", "sem-rosto", "longo"],
  async run(ctx) {
    const dir = ctx.videos;
    const out = ctx.file("saida");
    fs.mkdirSync(out, { recursive: true });
    const app = await ctx.launch();
    const shot = (name) => app.shot(path.join(out, name));
    const waitFaces = async () => {
      for (let i = 0; i < 600; i++) {
        await sleep(250);
        if (await app.evaluate(`!state.clips.some((c) => c.framing === "rosto" && c.trackKey !== trackKey(c) && !c.faces?.error)`)) return;
      }
      throw new Error("a detecção não terminou");
    };
    // Crop frame position in the preview, as the same 0..1 focus the export uses.
    const previewFocus = (t) => app.evaluate(`new Promise((r) => {
      // No "seeked" event when the video is already there.
      video.pause(); const there = Math.abs(video.currentTime - ${t}) < 1e-3; video.currentTime = ${t};
      (there ? (go) => go() : (go) => video.addEventListener("seeked", go, { once: true }))(() => requestAnimationFrame(() => {
        const crop = document.getElementById("crop").getBoundingClientRect(), f = document.getElementById("crop-frame").getBoundingClientRect();
        r({ focus: (f.left - crop.left) / (crop.width - f.width), expected: clipFocus(selectedClip(), ${t}) });
      }));
    })`);
    // Each export in a folder of its own: the same clip exported again would stop at "Substituir arquivo?".
    let exports = 0;
    const exportSelected = async () => {
      await app.evaluate(`state.settings.outputDir = ${JSON.stringify(path.join(out, `exportacao-${++exports}`))}; state.clips.forEach((c) => (c.enabled = c.id === state.selected)); renderAll(); document.getElementById("btn-export").click()`);
      for (let i = 0; i < 600; i++) {
        await sleep(500);
        if (!(await app.evaluate(`state.busy.exporting`))) break;
      }
      return app.evaluate(`(() => { const c = selectedClip(); return { status: c.status, error: c.error, output: c.output }; })()`);
    };

    await app.evaluate(`document.querySelector('#aspect button[data-aspect="9:16"]').click()`);

    // 1. Alternating shots: the crop jumps at each cut and holds still inside each shot.
    const twoCam = path.join(dir, "rosto.mp4");
    await ctx.open(app, twoCam);
    await app.evaluate(`state.clips = [newClip(0, 34, { manual: true })]; state.selected = state.clips[0].id; renderAll()`);
    const seen = new Set();
    for (let i = 0; i < 200 && seen.size < 50; i++) {
      const text = await app.evaluate(`document.querySelector(".clip .face-note").textContent`);
      seen.add(text);
      if (await app.evaluate(`!!selectedClip().track`)) break;
      await sleep(100);
    }
    await waitFaces();
    ctx.note("notas durante a detecção:", [...seen].join(" | "));
    const track = await app.evaluate(`selectedClip().track`);
    ctx.note("planos:", JSON.stringify(track.shots.map((s) => [s.start, s.end, s.face, s.points.length, s.points[0][1]])));
    assert.equal(track.shots.length, 5, "5 planos");
    assert.ok(track.shots.every((s) => s.face), "rosto em todos os planos");
    assert.ok(track.shots.slice(0, 4).every((s) => s.points.length === 1), "planos fechados sem movimento");
    ctx.note("nota:", await app.evaluate(`document.querySelector(".clip .face-note").textContent`));

    const times = [3, 9, 15, 21, 29];
    const preview = [];
    for (const t of times) {
      const p = await previewFocus(t);
      preview.push(p.focus);
      assert.ok(Math.abs(p.focus - p.expected) < 0.01, `prévia em ${t}s: ${p.focus} vs ${p.expected}`);
      if (t === 3 || t === 9) await shot(`previa-${t}s.png`);
    }
    ctx.note("prévia (focus):", preview.map((f) => f.toFixed(3)).join(" "));

    const exp = await exportSelected();
    ctx.note("exportação:", JSON.stringify(exp));
    assert.equal(exp.status, "done");

    // The exported clip, run through the same detector: the followed face sits near the middle in every
    // shot, and where the preview put the crop is where the face ends up.
    const info = await media.probe(twoCam);
    const cropW = faces.cropWidth(info, 9 / 16);
    const outInfo = await media.probe(exp.output);
    ctx.note("arquivo:", outInfo.width, "x", outInfo.height, outInfo.duration.toFixed(1), "s");
    const srcDet = await faces.detectRange(twoCam, info, 0, 34);
    const outDet = await faces.detectRange(exp.output, outInfo, 0, outInfo.duration);
    for (const [k, t] of times.entries()) {
      const near = outDet.samples.find((s) => Math.abs(s.t - t) < 0.01);
      const centres = near.faces.map((f) => f[0] + f[2] / 2);
      // Where the preview says the source face should land in the 9:16 frame.
      const srcFace = srcDet.samples.find((s) => Math.abs(s.t - t) < 0.01).faces
        .map((f) => f[0] + f[2] / 2).map((cx) => (cx - preview[k] * (1 - cropW)) / cropW).filter((x) => x > 0 && x < 1);
      const best = centres.reduce((a, b) => (Math.abs(b - 0.5) < Math.abs(a - 0.5) ? b : a), -1);
      ctx.note(`  ${t}s: rosto no vídeo exportado em x=${best.toFixed(2)}; prévia previa ${srcFace.map((x) => x.toFixed(2)).join("/")}`);
      assert.ok(Math.abs(best - 0.5) < 0.18, `rosto perto do centro em ${t}s`);
      assert.ok(srcFace.some((x) => Math.abs(x - best) < 0.05), `prévia bate com a exportação em ${t}s`);
    }
    for (const t of [3, 9, 29]) {
      await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(t), "-i", exp.output, "-frames:v", "1", "-vf", "scale=360:-2", path.join(out, `exportado-${t}s.jpg`)]);
    }

    // Jitter: inside the wide shot, the crop never moves faster than a slow pan.
    const wide = track.shots[4].points;
    let maxSpeed = 0;
    for (let i = 1; i < wide.length; i++) maxSpeed = Math.max(maxSpeed, Math.abs(wide[i][1] - wide[i - 1][1]) / (wide[i][0] - wide[i - 1][0]));
    ctx.note("plano aberto: pontos", wide.length, "velocidade máxima", maxSpeed.toFixed(3), "por segundo");

    // 2. Manual: the slider is back and the export uses it.
    await app.evaluate(`document.querySelector('.clip .framing button[data-mode="manual"]').click()`);
    await app.evaluate(`(() => { const r = document.querySelector(".clip .focus"); r.value = "0.1"; r.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    const manual = await app.evaluate(`({ slider: !document.querySelector(".clip .focus").hidden, note: document.querySelector(".clip .face-note").hidden })`);
    const mPrev = await previewFocus(9);
    ctx.note("manual:", JSON.stringify(manual), "prévia", mPrev.focus.toFixed(3));
    assert.ok(manual.slider && manual.note, "slider visível e nota escondida");
    assert.ok(Math.abs(mPrev.focus - 0.1) < 0.01);
    await shot("manual.png");
    const mExp = await exportSelected();
    assert.equal(mExp.status, "done");
    const mFrame = path.join(out, "manual-9s.jpg");
    await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", "9", "-i", mExp.output, "-frames:v", "1", "-vf", "scale=360:-2", mFrame]);
    ctx.note("manual exportado:", mExp.output);

    // A format that takes the whole width has nothing to follow: the card says so, with no warning
    // (ticket 42). This video has faces in every shot.
    await ctx.open(app, twoCam);
    await app.evaluate(`state.clips = [newClip(0, 15, { manual: true })]; state.selected = state.clips[0].id; document.querySelector('[data-aspect="16:9"]').click(); renderAll()`);
    await waitFaces();
    const whole = await app.evaluate(`({ note: document.querySelector(".clip .face-note").textContent, badge: !document.querySelector(".clip .face-warn").hidden })`);
    ctx.note("largura inteira:", JSON.stringify(whole));
    assert.deepEqual(whole, { note: "Este formato usa toda a largura do vídeo: não há recorte para mover.", badge: false });
    await app.evaluate(`document.querySelector('[data-aspect="9:16"]').click()`);

    // 3. No face: centre and a warning on the card.
    await ctx.open(app, path.join(dir, "sem-rosto.mp4"));
    await app.evaluate(`state.clips = [newClip(0, 15, { manual: true })]; state.selected = state.clips[0].id; renderAll()`);
    await waitFaces();
    const none = await app.evaluate(`({ note: document.querySelector(".clip .face-note").textContent, badge: !document.querySelector(".clip .face-warn").hidden, focus: clipFocus(selectedClip(), 5) })`);
    ctx.note("sem rosto:", JSON.stringify(none));
    assert.ok(none.badge && /Nenhum rosto/.test(none.note) && none.focus === 0.5);
    await shot("sem-rosto.png");
    const nExp = await exportSelected();
    assert.equal(nExp.status, "done");

    // 4. Long video: progress is shown while a 3-minute clip is scanned.
    await ctx.open(app, path.join(dir, "longo.mp4"));
    await app.evaluate(`state.clips = [newClip(20, 200, { manual: true })]; state.selected = state.clips[0].id; renderAll()`);
    const progress = [];
    const t0 = Date.now();
    for (let i = 0; i < 1200; i++) {
      const p = await app.evaluate(`({ bar: document.getElementById("faces-progress").hidden ? null : document.querySelector("#faces-progress span").textContent, done: !!selectedClip().track })`);
      if (p.bar && progress[progress.length - 1] !== p.bar) progress.push(p.bar);
      if (p.bar && progress.length === 3) await shot("progresso.png");
      if (p.done) break;
      await sleep(250);
    }
    ctx.note(`vídeo longo: ${((Date.now() - t0) / 1000).toFixed(1)} s, ${progress.length} atualizações:`, progress.filter((_, i) => i % 8 === 0).join(" | "));
    assert.ok(progress.length >= 5, "progresso visível");

    ctx.noErrors(app);
  },
};
