// Editor and local search (tickets 01 and 02's captions): open a video, check the min/max sync,
// find moments by speech and audio energy (it transcribes first, ticket 26), name a clip and transcribe
// with Whisper "base" (from the cache by then).
// Run through scripts/check-app.js (flow "editor").
const assert = require("node:assert/strict");

module.exports = {
  name: "editor",
  title: "Editor, busca local e legendas",
  fixtures: ["fala", "whisper"],
  async run(t) {
    const app = await t.launch();
    await app.shot(t.file("1-inicio.png"));
    await t.open(app, t.fixture("fala"));

    const sync = await app.evaluate(`(() => {
      const min = document.getElementById("opt-min"), max = document.getElementById("opt-max");
      min.value = "60"; max.value = "30"; min.dispatchEvent(new Event("change"));
      const a = [min.value, max.value];
      min.value = "60"; max.value = "45"; max.dispatchEvent(new Event("change"));
      return { minChanged: a, maxChanged: [min.value, max.value] };
    })()`);
    t.note("mínimo/máximo:", JSON.stringify(sync));
    assert.ok(Number(sync.minChanged[1]) >= 60, "subir o mínimo acima do máximo ajusta o máximo");
    assert.ok(Number(sync.maxChanged[0]) <= 45, "baixar o máximo abaixo do mínimo ajusta o mínimo");

    // The local search reads the speech (ticket 26): it transcribes first, cuts on whole sentences and
    // lists the clips best first, each with its rank and reason.
    assert.match(await app.evaluate(`document.getElementById("find-mode").textContent`), /Análise local · fala e energia do áudio/);
    await app.evaluate(`document.getElementById("opt-model").value = "base"; document.getElementById("opt-min").value = "10"; document.getElementById("opt-max").value = "30"; document.getElementById("btn-analyze").click()`);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 400_000, what: "a busca local terminar" });
    const found = await app.evaluate(`({ toast: document.getElementById("toast").textContent, cues: spokenCues().map((c) => [c.start, c.end]), ends: LascaShared.cueEnds(spokenCues()).map((e) => e.end),
      clips: state.clips.map((c) => ({ start: c.start, end: c.end, rank: c.rank, reason: c.reason })),
      card: document.querySelector(".clip.sel .reason")?.textContent ?? "", duration: state.video.duration })`);
    const clips = found.clips.map((c) => [+c.start.toFixed(1), +c.end.toFixed(1)]);
    t.note("cortes:", JSON.stringify(found.clips.map((c) => `${c.rank}º ${c.start.toFixed(1)}-${c.end.toFixed(1)} ${c.reason}`)));
    t.note("aviso:", found.toast);
    assert.ok(found.cues.length >= 3, "transcreveu antes de procurar");
    assert.ok(clips.length >= 1, "a busca local encontrou cortes");
    assert.match(found.toast, /^\d+ momentos? encontrados? pela fala e energia do áudio, do melhor para o pior\./);
    assert.deepEqual(found.clips.map((c) => c.rank), found.clips.map((_, i) => i + 1), "do melhor para o pior");
    assert.ok(found.clips.every((c) => c.reason), "todo corte tem motivo");
    assert.equal(found.card, `1º · ${found.clips[0].reason}`, "o motivo aparece no card");
    const at = (list, t) => list.some((x) => Math.abs(x - t) < 0.01);
    for (const c of found.clips) {
      assert.ok(at(found.cues.map((q) => q[0]), c.start) && (at(found.ends, c.end) || c.end >= found.duration - 1), `corte ${c.rank} em frases inteiras, no fim natural da última (ou até o fim do vídeo)`);
    }
    const inTime = [...clips].sort((x, y) => x[0] - y[0]);
    for (const [i, [s, e]] of inTime.entries()) {
      assert.ok(e - s >= 10 - 0.01 && e - s <= 30 + 0.01, `corte ${i + 1} dentro de 10 a 30 s (${(e - s).toFixed(1)} s)`);
      if (i) assert.ok(s >= inTime[i - 1][1] - 0.01, "cortes sem sobreposição");
    }
    await app.evaluate(`document.querySelector('.clip.sel .title').value = 'Meu primeiro corte'; document.querySelector('.clip.sel .title').dispatchEvent(new Event('input', {bubbles:true}))`);
    assert.equal(await app.evaluate(`selectedClip().title`), "Meu primeiro corte");
    await app.shot(t.file("2-cortes.png"));

    await app.evaluate(`document.getElementById("opt-model").value = "base"; document.getElementById("btn-transcribe").click()`);
    await app.waitFor(`!document.getElementById("btn-transcribe").disabled`, { timeoutMs: 400_000, what: "a transcrição terminar" });
    const tr = await app.evaluate(`({ cues: state.transcript?.cues.length ?? 0, source: state.settings.captionSource, status: document.getElementById("transcribe-status").textContent,
      text: (state.transcript?.cues ?? []).map(c => c.text).join(" ").slice(0, 160) })`);
    t.note("transcrição:", JSON.stringify(tr));
    assert.ok(tr.cues >= 3, "a transcrição tem falas");
    assert.equal(tr.source, "auto", "a legenda passa a ser a automática");
    await app.shot(t.file("3-legendas.png"));

    // Exportação desatualizada (ticket 31): a clip exported as it is keeps its ✓ when only the post text
    // changes, and loses it when the format changes, since its video would come out different.
    await app.evaluate(`(() => { const c = selectedClip(); c.status = "done"; c.output = "C:/corte.mp4"; c.exportedLook = LascaExport.look(c, state.settings, exportCaptions()); renderClips(); })()`);
    const mark = () => app.evaluate(`({ status: selectedClip().status, ok: Boolean(document.querySelector(".clip.sel .state.ok")) })`);
    assert.deepEqual(await mark(), { status: "done", ok: true }, "o corte exportado tem o ✓");
    await app.evaluate(`document.querySelector('.clip.sel .description').value = 'Texto do post'; document.querySelector('.clip.sel .description').dispatchEvent(new Event('input', {bubbles:true}))`);
    assert.deepEqual(await mark(), { status: "done", ok: true }, "a descrição vai só para o .txt: o ✓ fica");
    await app.evaluate(`document.querySelector('#aspect [data-aspect="16:9"]').click()`);
    assert.deepEqual(await mark(), { status: null, ok: false }, "o formato muda o vídeo: a exportação fica desatualizada");
    await app.evaluate(`document.querySelector('#aspect [data-aspect="9:16"]').click()`);
    // A correction inside the clip makes it stale too, and the card changes in place: what is being
    // typed in it keeps the focus.
    const typing = await app.evaluate(`(() => { const c = selectedClip(); c.status = "done"; c.exportedLook = LascaExport.look(c, state.settings, exportCaptions()); renderClips();
      const box = document.querySelector(".clip.sel .description"); box.focus();
      const q = state.transcript.cues.find((x) => x.end > c.start && x.start < c.end);
      setCorrection(LascaShared.cueKey(q), q.text + " corrigida", null);
      const still = document.activeElement === box && box.isConnected;
      setCorrection(LascaShared.cueKey(q), null, null);
      return { status: c.status, ok: Boolean(document.querySelector(".clip.sel .state.ok")), still }; })()`);
    assert.deepEqual(typing, { status: null, ok: false, still: true }, "a correção desatualiza sem redesenhar o card");
    t.noErrors(app);
  },
};
