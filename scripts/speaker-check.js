// "Quem fala" end to end (ticket 11). Videos (built by scripts/check-app.js): fala-aberta.mp4, 32.5 s of
// a real wide shot with three people where a host (left) speaks until 11.1 s and the guest (right) after;
// um-rosto.mp4, a single close-up. Run through scripts/check-app.js (flow "fala").
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const faces = require("../src/faces");
const media = require("../src/media");

const SWITCH = 11.1; // where the guest starts answering (hand-checked)

// One frame as grey bytes, w × h.
function grey(file, t, vf, w, h) {
  const r = spawnSync(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", `${vf}scale=${w}:${h},format=gray`, "-f", "rawvideo", "pipe:1"], { maxBuffer: 1 << 24 });
  if (r.status !== 0 || r.stdout.length !== w * h) throw new Error(`quadro de ${path.basename(file)} em ${t}s: ${r.stderr}`);
  return r.stdout;
}
// Mean absolute difference over the first n bytes.
const diff = (a, b, n) => { let s = 0; for (let i = 0; i < n; i++) s += Math.abs(a[i] - b[i]); return s / n; };

module.exports = {
  name: "fala",
  title: "Quem fala",
  fixtures: ["fala-aberta", "um-rosto"],
  async run(t) {
    const out = t.file("saida");
    fs.mkdirSync(out, { recursive: true });
    const wide = t.fixture("fala-aberta");
    const waitTrack = (app) => app.waitFor(`(() => { const c = selectedClip(); return c && c.trackKey === trackKey(c) && !!c.track; })() || !!selectedClip()?.faces?.error`,
      { timeoutMs: 300_000, what: "a análise de quem fala terminar" });
    const previewFocus = (app, s) => app.evaluate(`new Promise((r) => {
      video.pause(); const there = Math.abs(video.currentTime - ${s}) < 1e-3; video.currentTime = ${s};
      (there ? (go) => go() : (go) => video.addEventListener("seeked", go, { once: true }))(() => requestAnimationFrame(() => {
        const crop = document.getElementById("crop").getBoundingClientRect(), f = document.getElementById("crop-frame").getBoundingClientRect();
        r({ focus: (f.left - crop.left) / (crop.width - f.width), expected: clipFocus(selectedClip(), ${s}) });
      }));
    })`);
    const turnsOf = (app) => app.evaluate(`selectedClip().track.shots.flatMap((s) => s.turns.map((tn) => ({ ...tn, people: s.people })))`);

    // 1. A wide shot: the crop starts on the host and moves to the guest when she answers.
    let app = await t.launch();
    await app.evaluate(`document.querySelector('#aspect button[data-aspect="9:16"]').click()`);
    await t.open(app, wide);
    await app.evaluate(`state.clips = [newClip(0, 32.5, { manual: true })]; state.selected = state.clips[0].id; renderAll();
      document.querySelector('.clip.sel .framing button[data-mode="fala"]').click()`);
    const notes = new Set();
    const t0 = Date.now();
    for (let i = 0; i < 1200 && !(await app.evaluate(`!!selectedClip().track`)); i++) {
      notes.add(await app.evaluate(`document.querySelector(".clip.sel .face-note").textContent`));
      await t.sleep(250);
    }
    await waitTrack(app);
    t.note(`análise: ${((Date.now() - t0) / 1000).toFixed(1)} s; notas:`, [...notes].filter((n, i, a) => i < 3 || i === a.length - 1).join(" | "));
    const turns = await turnsOf(app);
    t.note("trechos:", turns.map((tn) => `${tn.start}-${tn.end}s x=${tn.x}`).join(", "));
    assert.ok(turns.length >= 2, "pelo menos uma troca");
    assert.ok(turns[0].x < 0.5, "começa em quem pergunta, à esquerda");
    const answer = turns.find((tn) => tn.x > 0.6);
    assert.ok(answer && Math.abs(answer.start - SWITCH) < 2, `vai para a convidada perto de ${SWITCH}s (foi em ${answer?.start}s)`);
    for (let i = 1; i < turns.length; i++) assert.ok(turns[i].start - turns[i - 1].start >= 2.5 - 1e-6, "nunca duas trocas em menos de 2,5 s");
    // Fraction of the time the crop holds whoever is speaking (left side before SWITCH, guest after).
    const info = await media.probe(wide);
    const cropW = faces.cropWidth(info, 9 / 16);
    const fracs = await app.evaluate(`(() => { const c = selectedClip(), r = []; for (let s = 0; s < 32.5; s += 0.1) r.push([s, clipFocus(c, s)]); return r; })()`);
    const right = fracs.filter(([s, f]) => { const cx = cropW / 2 + f * (1 - cropW); return s < SWITCH ? cx < 0.55 : cx > 0.6; }).length / fracs.length;
    t.note(`recorte em quem fala: ${(100 * right).toFixed(0)}% do tempo`);
    assert.ok(right >= 0.8, "o recorte fica em quem fala na maior parte do tempo");
    const ui = await app.evaluate(`({ blocks: document.querySelectorAll(".clip.sel .talk-seg").length, note: document.querySelector(".clip.sel .face-note").textContent, head: !!document.querySelector(".clip.sel .talk-head") })`);
    t.note("faixa:", JSON.stringify(ui));
    assert.equal(ui.blocks, turns.length, "um bloco por trecho na faixa");
    assert.ok(/troca/.test(ui.note) && ui.head);
    for (const s of [5, 25]) {
      const p = await previewFocus(app, s);
      assert.ok(Math.abs(p.focus - p.expected) < 0.01, `prévia em ${s}s: ${p.focus} vs ${p.expected}`);
    }
    await app.shot(path.join(out, "previa-25s.png"));
    const W = 90, H = 160, cw = Math.round(info.height * 9 / 16);
    // Exports the clip; at each instant the exported frame is the source window the preview shows (and
    // not the other side of the table).
    const exportAndCompare = async (times, label) => {
      await app.evaluate(`state.settings.outputDir = ${JSON.stringify(path.join(out, label))}; document.getElementById("btn-export").click()`);
      await app.waitFor(`!state.busy.exporting`, { timeoutMs: 300_000, what: "a exportação terminar" });
      const exp = await app.evaluate(`(() => { const c = selectedClip(); return { status: c.status, error: c.error, output: c.output }; })()`);
      t.note(`exportação (${label}):`, exp.status, exp.error ?? "");
      assert.equal(exp.status, "done");
      for (const s of times) {
        const f = (await previewFocus(app, s)).expected;
        const exported = grey(exp.output, s, "", W, H);
        const source = (focus) => grey(wide, s, `crop=${cw}:${info.height}:${Math.round((info.width - cw) * focus)}:0,`, W, H);
        // Only the upper 70 %: captions or titles never reach it.
        const n = Math.floor(H * 0.7) * W, same = diff(exported, source(f), n), other = diff(exported, source(f < 0.5 ? 0.95 : 0.05), n);
        t.note(`  ${s.toFixed(1)}s: foco ${f.toFixed(3)}, diferença ${same.toFixed(1)} (outro lado ${other.toFixed(1)})`);
        assert.ok(same < 12 && other > same * 2, `a exportação mostra a mesma janela da prévia em ${s}s`);
      }
    };
    await exportAndCompare([5, 25], "automatico");

    // 2. Correct the guest's answer: click its block and pick the face the host stretch used.
    const fixIdx = turns.indexOf(answer);
    await app.evaluate(`document.querySelectorAll(".clip.sel .talk-seg")[${fixIdx}].click()`);
    const pick = await app.evaluate(`[...document.querySelectorAll(".clip.sel .talk-who")].map((b) => ({ x: Number(b.dataset.x), text: b.textContent, on: b.classList.contains("on") }))`);
    t.note("escolha:", JSON.stringify(pick));
    assert.equal(pick.length, answer.people.length, "um botão por rosto do plano");
    await app.shot(path.join(out, "escolha.png"));
    await app.evaluate(`[...document.querySelectorAll(".clip.sel .talk-who")].find((b) => Number(b.dataset.x) === ${turns[0].x}).click()`);
    await waitTrack(app);
    const fixed = await turnsOf(app);
    t.note("corrigido:", fixed.map((tn) => `${tn.start}-${tn.end}s x=${tn.x}${tn.manual ? " (você)" : ""}`).join(", "));
    const manual = fixed.find((tn) => tn.manual);
    assert.ok(manual && manual.x === turns[0].x && Math.abs(manual.start - answer.start) < 0.01 && Math.abs(manual.end - answer.end) < 0.01, "o trecho corrigido usa o rosto escolhido");
    const at = (answer.start + answer.end) / 2;
    const fixedFocus = await previewFocus(app, at);
    assert.ok(Math.abs(fixedFocus.focus - fixedFocus.expected) < 0.01 && cropW / 2 + fixedFocus.expected * (1 - cropW) < 0.5, "a prévia vai para a esquerda no trecho corrigido");
    assert.ok(/1 trecho corrigido/.test(await app.evaluate(`document.querySelector(".clip.sel .face-note").textContent`)));
    await app.shot(path.join(out, "corrigido.png"));

    // 3. Export after the correction: the corrected stretch stays on the left, as the preview shows.
    await exportAndCompare([5, at, 30], "corrigido");
    t.noErrors(app);
    await app.close();

    // 4. The correction is saved with the project and comes back after a restart.
    app = await t.launch();
    await t.open(app, wide);
    await app.waitFor(`state.clips.length === 1 && state.clips[0].framing === "fala"`, { timeoutMs: 20_000, what: "o projeto voltar" });
    await app.evaluate(`select(state.clips[0].id)`);
    await waitTrack(app);
    const back = await turnsOf(app);
    t.note("depois de reiniciar:", JSON.stringify(await app.evaluate(`selectedClip().speakers`)));
    assert.deepEqual(back.map((tn) => [tn.start, tn.end, tn.x, tn.manual]), fixed.map((tn) => [tn.start, tn.end, tn.x, tn.manual]), "mesmos trechos e a mesma correção");

    // "Voltar ao automático" undoes it.
    const mi = back.findIndex((tn) => tn.manual);
    await app.evaluate(`document.querySelectorAll(".clip.sel .talk-seg")[${mi}].click()`);
    await app.evaluate(`document.querySelector(".clip.sel .talk-auto").click()`);
    await waitTrack(app);
    const undone = await turnsOf(app);
    assert.deepEqual(undone.map((tn) => [tn.start, tn.x]), turns.map((tn) => [tn.start, tn.x]), "volta aos trechos automáticos");
    assert.ok(!undone.some((tn) => tn.manual));

    // 5. One person visible: the same track as "Seguir o rosto".
    await t.open(app, t.fixture("um-rosto"));
    await app.evaluate(`state.clips = [newClip(0, 16, { manual: true })]; state.selected = state.clips[0].id; renderAll();
      document.querySelector('.clip.sel .framing button[data-mode="fala"]').click()`);
    await waitTrack(app);
    const one = await app.evaluate(`({ points: selectedClip().track.shots.map((s) => s.points), note: document.querySelector(".clip.sel .face-note").textContent })`);
    await app.evaluate(`document.querySelector('.clip.sel .framing button[data-mode="rosto"]').click()`);
    await waitTrack(app);
    const follow = await app.evaluate(`selectedClip().track.shots.map((s) => s.points)`);
    t.note("um rosto:", one.note, JSON.stringify(one.points));
    assert.ok(/Só 1 rosto/.test(one.note));
    assert.deepEqual(one.points, follow, "igual a Seguir o rosto");

    t.noErrors(app);
  },
};
