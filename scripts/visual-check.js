// Screenshots of every screen (ticket 17's "antes" and "depois"): the empty editor, the editor with a
// video and its clips, a clip selected from the episode strip, the Baixar tab with a transcribed file
// and the settings; on the way, the embedded heading font loads, nothing comes from the internet, the
// 9:16 preview sits beside the source and a click on a clip's mark selects its card. Run through scripts/check-app.js (flow "visual"); `--keep` keeps the images.
const assert = require("node:assert/strict");

module.exports = {
  name: "visual",
  title: "Telas do app (capturas)",
  fixtures: ["fala", "palavras", "whisper"],
  async run(t) {
    const app = await t.launch();
    // The headings use the embedded font, and everything the page loaded came from the app itself.
    const page = await app.evaluate(`document.fonts.ready.then(() => ({
      font: document.fonts.check("650 16px 'Bricolage Grotesque'") && [...document.fonts].some((f) => f.family.includes("Bricolage") && f.status === "loaded"),
      heading: getComputedStyle(document.querySelector("#empty h1")).fontFamily,
      remote: performance.getEntriesByType("resource").map((r) => r.name).filter((u) => !/^(file|data|blob):/.test(u)),
    }))`);
    t.note("página:", JSON.stringify(page));
    assert.ok(page.font, "a Bricolage Grotesque embutida carregou");
    assert.match(page.heading, /^"?Bricolage Grotesque/);
    assert.deepEqual(page.remote, [], "nada vem da internet");
    await app.shot(t.file("1-editor-vazio.png"));

    await t.open(app, t.fixture("fala"));
    await app.evaluate(`document.getElementById("opt-min").value = "10"; document.getElementById("opt-max").value = "30"; document.getElementById("btn-analyze").click()`);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 180_000, what: "a busca local terminar" });
    const n = await app.evaluate(`state.clips.length`);
    assert.ok(n >= 2, "a busca achou pelo menos 2 cortes");
    await app.waitFor(`state.clips.every((c) => c.thumb)`, { timeoutMs: 30_000, what: "as miniaturas" });
    await app.evaluate(`seek(state.clips[0].start + 3)`);
    await t.sleep(800);
    // Beside the source, the 9:16 preview of the selected clip, at the export's proportions.
    const side = await app.evaluate(`(() => { const r = document.getElementById("vertical-preview").getBoundingClientRect(); return { hidden: document.getElementById("vertical-preview").hidden, ratio: r.width / r.height }; })()`);
    t.note("prévia vertical:", JSON.stringify(side));
    assert.ok(!side.hidden && Math.abs(side.ratio - 9 / 16) < 0.01, "a prévia 9:16 aparece ao lado do vídeo");
    await app.shot(t.file("2-editor-cortes.png"));

    // A click on the second clip's mark on the episode strip selects its card.
    const picked = await app.evaluate(`(() => {
      const c = state.clips[1], r = document.querySelector('.region[data-id="' + c.id + '"]').getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const target = document.elementFromPoint(x, y);
      for (const type of ["pointerdown", "pointerup"]) target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1 }));
      return { want: c.id, selected: state.selected, card: Number(document.querySelector(".clip.sel")?.dataset.id) };
    })()`);
    t.note("clique na lasca:", JSON.stringify(picked));
    assert.equal(picked.selected, picked.want, "clicar na lasca seleciona o corte");
    assert.equal(picked.card, picked.want, "e o card dele");
    await t.sleep(800);
    await app.shot(t.file("3-editor-lasca.png"));

    await app.evaluate(`document.getElementById("btn-settings").click()`);
    await t.sleep(400);
    await app.shot(t.file("4-configuracoes.png"));
    await app.evaluate(`document.getElementById("settings-close").click()`);

    await app.evaluate(`setTab("downloads"); document.getElementById("dl-model").value = "base"; document.getElementById("dl-language").value = "pt"`);
    await app.shot(t.file("5-baixar-vazio.png"));
    const id = await app.evaluate(`addLocalFile(${JSON.stringify(t.fixture("palavras"))}); downloads[0].id`);
    await app.waitFor(`(() => { const d = downloads.find((x) => x.id === ${id}); return d && (d.status === "done" || d.status === "error") && !dlRunning; })()`,
      { timeoutMs: 300_000, what: "a transcrição do arquivo" });
    await t.sleep(400);
    await app.shot(t.file("6-baixar-transcrito.png"));
    t.noErrors(app);
  },
};
