// "Gostei" and "Não gostei" (ticket 36) on a synthetic video: the buttons on a card of the search and
// on a manual one, the reason field, the rating and reason coming back after a restart, a new search
// keeping the rated clip, and scripts/avaliados.js reading what was saved. Run through
// scripts/check-app.js (flow "avaliar").
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const CARD = (id) => `(() => { const li = document.querySelector('.clip[data-id="${id}"]'); return {
  pressed: [...li.querySelectorAll(".rating button")].filter((b) => b.classList.contains("on")).map((b) => b.textContent),
  labels: [...li.querySelectorAll(".rating button")].map((b) => b.textContent),
  why: li.querySelector(".rating-why")?.value ?? null }; })()`;
const click = (id, rating) => `document.querySelector('.clip[data-id="${id}"] [data-rating="${rating}"]').click()`;
const type = (id, why) => `(() => { const el = document.querySelector('.clip[data-id="${id}"] .rating-why'); el.value = ${JSON.stringify(why)}; el.dispatchEvent(new Event("input", { bubbles: true })); })()`;
const search = `document.getElementById("opt-min").value = "10"; document.getElementById("opt-max").value = "30"; document.getElementById("btn-analyze").click()`;

module.exports = {
  name: "avaliar",
  title: "Gostei e não gostei",
  fixtures: ["energia"],
  async run(t) {
    const video = t.file("episodio.mp4");
    fs.copyFileSync(t.fixture("energia"), video);
    let app = await t.launch();
    await t.open(app, video);
    await app.evaluate(search);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 120_000, what: "a busca terminar" });
    assert.ok((await app.evaluate(`state.clips.length`)) >= 1, "a busca achou cortes");
    const found = await app.evaluate(`state.clips[0].id`);
    await app.evaluate(`addManualClip(); addManualClip()`);
    const [manual, unrated] = await app.evaluate(`state.clips.filter((c) => c.manual).map((c) => c.id)`);

    // 1. Unrated: both buttons, no reason field, and the click doesn't take the selection.
    let card = await app.evaluate(CARD(found));
    assert.deepEqual(card, { pressed: [], labels: ["Gostei", "Não gostei"], why: null });
    const selected = await app.evaluate(`state.selected`);

    // 2. Mark, switch, unmark, mark again, with the reason.
    await app.evaluate(click(found, "gostei"));
    card = await app.evaluate(CARD(found));
    assert.deepEqual([card.pressed, card.why], [["Gostei"], ""], "marcado, com o campo do motivo");
    assert.equal(await app.evaluate(`state.selected`), selected, "avaliar não troca o corte selecionado");
    await app.evaluate(type(found, "abre forte"));
    await app.evaluate(click(found, "nao-gostei"));
    card = await app.evaluate(CARD(found));
    assert.deepEqual([card.pressed, card.why], [["Não gostei"], ""], "o outro botão troca, e o motivo sai");
    await app.evaluate(click(found, "nao-gostei"));
    card = await app.evaluate(CARD(found));
    assert.deepEqual([card.pressed, card.why], [[], null], "o mesmo botão tira");
    await app.evaluate(click(found, "gostei"));
    await app.evaluate(type(found, "abre forte"));
    await app.evaluate(click(manual, "nao-gostei"));
    await app.evaluate(`select(${manual}); document.querySelector('.clip[data-id="${found}"]').scrollIntoView({ block: "center" })`);
    await app.shot(t.file("avaliacao.png"));
    assert.equal((await app.evaluate(CARD(found))).why, "abre forte", "o motivo fica no card redesenhado");

    // 3. Restart: everything comes back.
    await app.evaluate(`flushProject(true)`);
    t.noErrors(app);
    await app.close();
    app = await t.launch();
    await t.open(app, video);
    await app.waitFor(`state.clips.length > 0`, { timeoutMs: 10_000, what: "o projeto voltar" });
    assert.deepEqual((await app.evaluate(CARD(found))).pressed, ["Gostei"]);
    assert.equal((await app.evaluate(CARD(found))).why, "abre forte");
    assert.deepEqual((await app.evaluate(CARD(manual))).pressed, ["Não gostei"]);
    assert.deepEqual((await app.evaluate(CARD(unrated))).pressed, [], "o não avaliado continua não avaliado");

    // 4. A new search keeps the rated clip, out of the ranking, and finds what it finds around it.
    await app.evaluate(search);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 120_000, what: "a nova busca terminar" });
    const after = await app.evaluate(`(() => { const r = state.clips.find((c) => c.id === ${found}); return {
      rating: r?.rating, rank: r?.rank, why: document.querySelector('.clip[data-id="${found}"] .reason')?.textContent ?? "", first: state.clips[0].rank,
      twins: state.clips.filter((c) => c.start === r.start && c.end === r.end).length }; })()`);
    t.note("depois da nova busca:", JSON.stringify(after));
    assert.deepEqual([after.rating, after.rank, after.twins], ["gostei", null, 1]);
    assert.ok(!after.why.includes("º"), "o card não mostra a posição da busca antiga");
    assert.ok(after.first >= 1, "o primeiro da lista é um achado da nova busca");

    // 5. The listing for the answer key.
    await app.evaluate(`flushProject(true)`);
    t.noErrors(app);
    await app.close();
    const dir = path.join(path.dirname(t.settingsFile), "projetos");
    const list = spawnSync(process.execPath, [path.join(__dirname, "avaliados.js"), dir], { encoding: "utf8" });
    t.note("listagem:", list.stdout.trim());
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /episodio\.mp4/);
    assert.match(list.stdout, /local {2}gostei {2}abre forte/);
    assert.match(list.stdout, /manual {2}nao-gostei/);
  },
};
