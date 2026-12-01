// "Duas pessoas" end to end (ticket 09). Videos (built by scripts/check-app.js): duas.mp4, a shot with two
// people side by side, then a cut to a wide shot with three people; um-rosto.mp4, one person only.
// Run through scripts/check-app.js (flow "duas").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const faces = require("../src/faces");
const media = require("../src/media");

let out; // the flow's output folder, set by run()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One frame as small grey pixels: `rect` (source pixels) of `file` at time t, scaled to 135×120.
async function patch(file, t, rect) {
  const crop = rect ? `crop=${rect.w}:${rect.h}:${rect.x}:${rect.y},` : "";
  const raw = path.join(out, "patch.gray");
  await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(t), "-i", file, "-frames:v", "1",
    "-vf", `${crop}scale=135:120:flags=area,format=gray`, "-f", "rawvideo", raw]);
  return fs.readFileSync(raw);
}
const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

module.exports = {
  name: "duas",
  title: "Duas pessoas",
  fixtures: ["duas", "um-rosto"],
  async run(ctx) {
    const dir = ctx.videos;
    out = ctx.file("saida");
    fs.mkdirSync(out, { recursive: true });
    const app = await ctx.launch();
    const shot = (name) => app.shot(path.join(out, name));
    const waitFaces = async () => {
      for (let i = 0; i < 600; i++) {
        await sleep(250);
        if (await app.evaluate(`!state.clips.some((c) => usesFaces(c) && c.trackKey !== trackKey(c) && !c.faces?.error)`)) return;
      }
      throw new Error("a detecção não terminou");
    };
    // What the preview draws at time t: the montage canvas and its two source windows.
    const preview = (t) => app.evaluate(`new Promise((r) => {
      // No "seeked" event when the video is already there.
      video.pause(); const there = Math.abs(video.currentTime - ${t}) < 1e-3; video.currentTime = ${t};
      (there ? (go) => go() : (go) => video.addEventListener("seeked", go, { once: true }))(() => requestAnimationFrame(() => {
        const cv = document.getElementById("pair-preview");
        r({ visible: !cv.hidden, w: cv.getBoundingClientRect().width, h: cv.getBoundingClientRect().height, win: pairWindows(selectedClip(), ${t}) });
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
    const note = () => app.evaluate(`document.querySelector(".clip .face-note").textContent`);

    await app.evaluate(`document.querySelector('#aspect button[data-aspect="9:16"]').click()`);

    // 1. Two people, then a wide shot with three: the two biggest go on top and bottom.
    const file = path.join(dir, "duas.mp4");
    await ctx.open(app, file);
    // Captions (as if Whisper had run) and a title, to see both over the seam in the preview and the export.
    const srt = path.join(dir, "legenda.srt");
    fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:09,000\nA gente mudou de casa trezentas e trinta vezes\n\n2\n00:00:10,000 --> 00:00:22,000\nE cada lugar ensinou alguma coisa nova\n", "utf8");
    await app.evaluate(`state.transcript = { srtPath: ${JSON.stringify(srt)}, cues: [
      { start: 1, end: 9, text: "A gente mudou de casa trezentas e trinta vezes" },
      { start: 10, end: 22, text: "E cada lugar ensinou alguma coisa nova" }] };
      state.settings.captionSource = "auto"; state.settings.captionStyle = "curtas";
      state.clips = [newClip(0, 23.7, { manual: true, title: "Duas pessoas no estúdio" })]; state.selected = state.clips[0].id; renderAll()`);
    await app.evaluate(`document.querySelector('.clip .framing button[data-mode="duas"]').click()`);
    await waitFaces();
    const track = await app.evaluate(`selectedClip().track`);
    ctx.note("trilha:", JSON.stringify(track));
    assert.ok(track.hasPair, "duas pessoas encontradas");
    assert.deepEqual(track.shots.map((s) => s.pair), [true, true]);
    assert.equal(track.maxPeople, 3, "três rostos no plano aberto");
    const ui = await app.evaluate(`({ note: document.querySelector(".clip .face-note").textContent, swap: !document.querySelector(".clip .swap").hidden,
      suggest: !document.querySelector(".clip .suggest-follow").hidden, badge: !document.querySelector(".clip .face-warn").hidden })`);
    ctx.note("card:", JSON.stringify(ui));
    assert.ok(ui.swap && !ui.suggest && !ui.badge && /2 maiores de 3/.test(ui.note));

    // The two biggest faces of the wide shot (by the same detector, straight from the cache) are the
    // ones in the windows; the smaller third one is not centred in either.
    const info = await media.probe(file);
    const det = await faces.detectRange(file, info, 0, 23.7);
    const wide = faces.peopleOf(det.samples.filter((s) => s.t > 10 && s.t < 23.5));
    ctx.note("plano aberto, pessoas (cx, altura):", wide.map((p) => `${p.cx.toFixed(2)}/${p.h.toFixed(2)}`).join(" "));
    const centre = (side) => track.shots[1][side].x + track.size.w / 2;
    const biggest = wide.slice(0, 2).map((p) => p.cx).sort((a, b) => a - b);
    assert.ok(Math.abs(centre("left") - biggest[0]) < 0.01 && Math.abs(centre("right") - biggest[1]) < 0.01, "os dois maiores");
    assert.ok(wide.length >= 3 && Math.abs(centre("left") - wide[2].cx) > 0.05, "o menor fica de fora do centro");

    const times = [5, 15];
    const before = {};
    for (const t of times) {
      const p = await preview(t);
      before[t] = p.win;
      assert.ok(p.visible && Math.abs(p.w / p.h - 9 / 16) < 0.01, "prévia vertical visível");
      await shot(`previa-${t}s.png`);
    }
    ctx.note("prévia, janelas em 5 s:", JSON.stringify(before[5]));

    const exp = await exportSelected();
    ctx.note("exportação:", JSON.stringify(exp));
    assert.equal(exp.status, "done");
    const outInfo = await media.probe(exp.output);
    ctx.note("arquivo:", outInfo.width, "x", outInfo.height, outInfo.duration.toFixed(1), "s");
    assert.ok(outInfo.width === 1080 && outInfo.height === 1920);

    // Each exported half is the source window the preview drew (and not the other one). Compared on a
    // strip of each half that the title (top 11–20%) and the caption (on the seam) don't cover.
    const band = { from: 0.45, to: 0.85 };
    const sub = (r) => ({ x: Math.round(r.x), y: Math.round(r.y + r.h * band.from), w: Math.round(r.w), h: Math.round(r.h * (band.to - band.from)) });
    const halves = { top: { x: 0, y: 0, w: 1080, h: 960 }, bottom: { x: 0, y: 960, w: 1080, h: 960 } };
    const compare = async (output, wins, t) => {
      const res = {};
      for (const side of ["top", "bottom"]) {
        const got = await patch(output, t + 0.5, sub(halves[side]));
        const other = side === "top" ? "bottom" : "top";
        res[side] = { same: diff(got, await patch(file, t + 0.5, sub(wins[side]))), other: diff(got, await patch(file, t + 0.5, sub(wins[other]))) };
      }
      return res;
    };
    for (const t of times) {
      const c = await compare(exp.output, before[t], t);
      ctx.note(`  ${t}s: diferença média da metade de cima ${c.top.same.toFixed(1)} (contra a outra pessoa ${c.top.other.toFixed(1)}), de baixo ${c.bottom.same.toFixed(1)} (${c.bottom.other.toFixed(1)})`);
      assert.ok(c.top.same < 12 && c.bottom.same < 12 && c.top.same < c.top.other / 2 && c.bottom.same < c.bottom.other / 2, `prévia = exportação em ${t}s`);
    }

    // The exported clip through the same detector: one face per half, near the middle across, and where
    // the source face at that instant falls inside its window is where it shows up in the export. (The
    // windows hold the shot's median, so a person leaning at that instant sits off-centre in both.)
    const outDet = await faces.detectRange(exp.output, outInfo, 0, outInfo.duration);
    for (const t of [3, 6, 12, 18]) {
      const at = (d) => d.samples.find((s) => Math.abs(s.t - t) < 0.01).faces.map((f) => ({ cx: f[0] + f[2] / 2, cy: f[1] + f[3] / 2, h: f[3] }));
      const shot = track.shots.find((s) => t >= s.start && t < s.end);
      const mapped = (win) => at(det).map((f) => (f.cx - win.x) / track.size.w).filter((x) => x > 0 && x < 1);
      const got = at(outDet);
      // The framed person is the face nearest the middle of its half; in the wide shot a neighbour sitting
      // close can show up at the edge too (see ticket 09's limits).
      const nearest = (xs) => xs.sort((a, b) => Math.abs(a.cx - 0.5) - Math.abs(b.cx - 0.5))[0];
      const top = nearest(got.filter((f) => f.cy < 0.5)), bottom = nearest(got.filter((f) => f.cy >= 0.5));
      const want = { top: mapped(shot.left), bottom: mapped(shot.right) };
      ctx.note(`  ${t}s: rosto de cima em x=${top?.cx.toFixed(2)} (fonte prevê ${want.top.map((x) => x.toFixed(2)).join("/")}); de baixo em x=${bottom?.cx.toFixed(2)} (${want.bottom.map((x) => x.toFixed(2)).join("/")})`);
      assert.ok(top && bottom, `um rosto em cada metade em ${t}s`);
      assert.ok(Math.abs(top.cx - 0.5) < 0.2 && Math.abs(bottom.cx - 0.5) < 0.2, `rostos perto do centro em ${t}s`);
      assert.ok(want.top.some((x) => Math.abs(x - top.cx) < 0.06) && want.bottom.some((x) => Math.abs(x - bottom.cx) < 0.06), `a exportação bate com a fonte em ${t}s`);
    }
    for (const t of times) {
      await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(t), "-i", exp.output, "-frames:v", "1", "-vf", "scale=540:-2", path.join(out, `exportado-${t}s.jpg`)]);
    }

    // 2. "Inverter": the right-hand person goes on top, in the preview and in the export.
    await app.evaluate(`document.querySelector(".clip .swap").click()`);
    const swapped = await preview(5);
    assert.deepEqual(swapped.win, { top: before[5].bottom, bottom: before[5].top }, "a prévia troca as metades");
    assert.ok(await app.evaluate(`document.querySelector(".clip .swap").classList.contains("on")`));
    await shot("previa-invertida-5s.png");
    const sExp = await exportSelected();
    assert.equal(sExp.status, "done");
    const s5 = await compare(sExp.output, swapped.win, 5);
    ctx.note(`  invertido, 5s: cima ${s5.top.same.toFixed(1)} (${s5.top.other.toFixed(1)}), baixo ${s5.bottom.same.toFixed(1)} (${s5.bottom.other.toFixed(1)})`);
    assert.ok(s5.top.same < s5.top.other / 2 && s5.bottom.same < s5.bottom.other / 2, "a exportação troca as metades");
    await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", "5", "-i", sExp.output, "-frames:v", "1", "-vf", "scale=540:-2", path.join(out, "exportado-invertido-5s.jpg")]);

    // 3. One person only: the card warns and offers "Seguir o rosto".
    await ctx.open(app, path.join(dir, "um-rosto.mp4"));
    await app.evaluate(`state.clips = [newClip(0, 16, { manual: true })]; state.selected = state.clips[0].id; renderAll()`);
    await app.evaluate(`document.querySelector('.clip .framing button[data-mode="duas"]').click()`);
    await waitFaces();
    const one = await app.evaluate(`({ note: document.querySelector(".clip .face-note").textContent, kind: document.querySelector(".clip .face-note").className,
      suggest: !document.querySelector(".clip .suggest-follow").hidden, badge: document.querySelector(".clip .face-warn").textContent })`);
    ctx.note("um rosto:", JSON.stringify(one));
    assert.ok(one.suggest && /warn/.test(one.kind) && /Só 1 rosto/.test(one.note) && /Seguir o rosto/.test(one.note));
    await preview(5);
    await shot("um-rosto.png");
    await app.evaluate(`document.querySelector(".clip .suggest-follow").click()`);
    await waitFaces();
    const back = await app.evaluate(`({ framing: selectedClip().framing, note: document.querySelector(".clip .face-note").textContent, canvas: document.getElementById("pair-preview").hidden, crop: !document.getElementById("crop").hidden })`);
    ctx.note("depois de \"Usar Seguir o rosto\":", JSON.stringify(back));
    assert.ok(back.framing === "rosto" && back.canvas && back.crop && /Seguindo o rosto/.test(back.note));

    fs.rmSync(path.join(out, "patch.gray"), { force: true });
    ctx.noErrors(app);
  },
};
