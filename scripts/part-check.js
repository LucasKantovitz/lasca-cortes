// "Criar parte 2" (ticket 38) on a synthetic video: the button on the card makes a selected clip that
// starts where the first ends and looks like it; part 2 makes part 3; the parts come back after a
// restart; near the end of the video the button says why nothing was made. Run through
// scripts/check-app.js (flow "parte").
const assert = require("node:assert/strict");
const fs = require("node:fs");

const parts = `state.clips.map((c) => ({ start: c.start, end: c.end, part: c.part, title: c.title, framing: c.framing }))`;
const next = `document.querySelector(".clip.sel .next-part").click()`;

module.exports = {
  name: "parte",
  title: "Criar parte 2",
  fixtures: ["energia"],
  async run(t) {
    const video = t.file("episodio.mp4");
    fs.copyFileSync(t.fixture("energia"), video);
    let app = await t.launch();
    await t.open(app, video);
    await app.evaluate(`(() => {
      const c = newClip(5, 15, { manual: true, title: "Tema", framing: "manual" });
      state.clips.push(c); select(c.id); renderAll();
    })()`);
    assert.equal(await app.evaluate(`document.querySelector(".clip.sel .next-part").textContent`), "Criar parte 2");

    await app.evaluate(next);
    let list = await app.evaluate(parts);
    t.note("partes:", JSON.stringify(list));
    assert.deepEqual(list, [
      { start: 5, end: 15, part: 1, title: "Tema", framing: "manual" },
      { start: 15, end: 25, part: 2, title: "Tema · Parte 2", framing: "manual" },
    ]);
    const card = await app.evaluate(`({ selected: selectedClip().part, button: document.querySelector(".clip.sel .next-part").textContent,
      reason: document.querySelector(".clip.sel .reason").textContent, time: video.currentTime })`);
    assert.deepEqual([card.selected, card.button, card.reason], [2, "Criar parte 3", "Continuação de 0:05 – 0:15"]);
    assert.ok(Math.abs(card.time - 15) < 0.5, "o vídeo vai para o início da parte");
    await app.evaluate(next);
    assert.equal((await app.evaluate(parts))[2].title, "Tema · Parte 3");
    assert.equal(await app.evaluate(`exportJob([state.clips[1]]).clips[0].number`), 2, "exportado sozinho, o corte mantém o número do card");

    // Restart.
    await app.evaluate(`flushProject(true)`);
    t.noErrors(app);
    await app.close();
    app = await t.launch();
    await t.open(app, video);
    await app.waitFor(`state.clips.length === 3`, { timeoutMs: 10_000, what: "o projeto voltar" });
    list = await app.evaluate(parts);
    assert.deepEqual(list.map((c) => c.part), [1, 2, 3]);

    // Too little video left: nothing is made and the user is told.
    await app.evaluate(`(() => { const d = state.video.duration, c = newClip(d - 5, d - 1, { manual: true }); state.clips.push(c); select(c.id); renderAll(); })()`);
    const before = await app.evaluate(`state.clips.length`);
    await app.evaluate(next);
    assert.equal(await app.evaluate(`state.clips.length`), before, "nenhum corte novo");
    assert.equal(await app.evaluate(`document.getElementById("toast").textContent`), "Não há vídeo suficiente depois deste corte.");
    t.noErrors(app);
  },
};
