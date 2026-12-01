// "Tirar trecho" (ticket 45) on a synthetic video whose tone rises steadily (the pitch tells which moment
// of the source is playing): X at the start and again at the end takes the stretch out of the selected
// clip, the card shows it with the duration of what stays and the strip crosses it out; Esc cancels a
// half-marked stretch; "Tocar" jumps over it; the export leaves it out with no click at the seam; the
// stretch comes back with the project; ✕ gives it back and leaves the export out of date; a stretch too
// short is refused with a message. Run through scripts/check-app.js (flow "trecho").
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const audio = require("./lib/audio");

const key = (k) => `document.body.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true }))`;
const CARD = `(() => { const li = document.querySelector(".clip.sel"); return {
  chips: [...li.querySelectorAll(".removed .restore")].map((b) => b.textContent), dur: li.querySelector(".dur").textContent,
  marks: document.querySelectorAll(".region.sel .removed-mark").length, button: document.getElementById("btn-cut-out").firstChild.textContent.trim() }; })()`;
const toast = `document.getElementById("toast").textContent`;

module.exports = {
  name: "trecho",
  title: "Tirar um trecho do meio do corte",
  fixtures: ["tom"],
  async run(t) {
    const video = t.file("episodio.mp4");
    fs.copyFileSync(t.fixture("tom"), video);
    const out = t.file("cortes");
    let app = await t.launch();
    await t.open(app, video);
    await app.evaluate(`(() => { const c = newClip(10, 30, { manual: true }); state.clips.push(c); select(c.id); renderAll(); })()`);

    // 1. X at 15 s marks the start; X at 20 s takes 15–20 out.
    await app.evaluate(`seek(15); ${key("x")}`);
    assert.equal((await app.evaluate(CARD)).button, "Tirar até aqui");
    assert.ok((await app.evaluate(toast)).startsWith("Trecho começa em 0:15"));
    assert.equal(await app.evaluate(`document.querySelectorAll(".region.sel .cut-mark").length`), 1, "o começo marcado aparece na linha do tempo");
    await app.evaluate(`seek(20); ${key("x")}`);
    assert.deepEqual(await app.evaluate(`selectedClip().removed`), [{ start: 15, end: 20 }]);
    let card = await app.evaluate(CARD);
    t.note("card:", JSON.stringify(card));
    assert.deepEqual(card, { chips: ["0:15–0:20 ✕"], dur: "15 s", marks: 1, button: "Tirar trecho" });
    await app.shot(t.file("trecho-tirado.png"));

    // 2. Esc cancels a stretch marked halfway; a stretch too short is refused.
    await app.evaluate(`seek(24); ${key("x")}; ${key("Escape")}`);
    assert.equal((await app.evaluate(CARD)).button, "Tirar trecho");
    assert.equal(await app.evaluate(`document.querySelectorAll(".region.sel .cut-mark").length`), 0);
    await app.evaluate(`seek(25); ${key("x")}; seek(25.1); ${key("x")}`);
    assert.equal(await app.evaluate(toast), "Esse trecho é curto demais para tirar.");
    assert.deepEqual(await app.evaluate(`selectedClip().removed`), [{ start: 15, end: 20 }]);

    // 3. "Tocar" jumps over the stretch.
    const jumped = await app.evaluate(`(() => { const play = video.play; video.play = () => Promise.resolve(); playClip(selectedClip()); video.play = play; seek(16); checkPlayEnd(); const at = video.currentTime; state.playUntil = null; return at; })()`);
    assert.ok(Math.abs(jumped - 20) < 0.05, `"Tocar" pula o trecho (foi para ${jumped})`);

    // 4. Export: 15 s, source 10–15 then 20–30 (tone at 300 + 20·t Hz), no click at the seam.
    const results = await app.evaluate(`(() => { const job = exportJob([selectedClip()]); return api.exportClips({ ...job, settings: { ...job.settings, outputDir: ${JSON.stringify(out)} } }); })()`);
    t.note("exportação:", JSON.stringify(results));
    assert.ok(results[0].ok, results[0].error);
    const file = results[0].path;
    const probe = Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).stdout.toString());
    const s = audio.samples(file);
    const pitch = (from, to) => audio.pitch(s, from, to);
    const jump = audio.maxJump(s);
    t.note(`vídeo: ${probe.toFixed(2)} s; ${pitch(2, 3).toFixed(0)} Hz antes da emenda (fonte em 12,5 s: 550), ${pitch(7, 8).toFixed(0)} Hz depois (fonte em 22,5 s: 750); maior salto ${jump.toFixed(3)}`);
    assert.ok(Math.abs(probe - 15) < 0.15, "o trecho tirado não entra no vídeo");
    assert.ok(Math.abs(pitch(2, 3) - 550) < 20 && Math.abs(pitch(7, 8) - 750) < 20, "os dois lados da emenda vêm do lugar certo");
    assert.ok(jump < 0.1, "sem estalo na emenda");

    // 5. Restart: the stretch comes back with the project.
    await app.evaluate(`flushProject(true)`);
    t.noErrors(app);
    await app.close();
    app = await t.launch();
    await t.open(app, video);
    await app.waitFor(`state.clips.length === 1`, { timeoutMs: 10_000, what: "o projeto voltar" });
    await app.evaluate(`select(state.clips[0].id)`);
    assert.deepEqual(await app.evaluate(`selectedClip().removed`), [{ start: 15, end: 20 }]);
    assert.deepEqual((await app.evaluate(CARD)).chips, ["0:15–0:20 ✕"]);

    // 6. ✕ gives the stretch back, and an export made before it is out of date.
    await app.evaluate(`(() => { const c = selectedClip(); c.status = "done"; c.exportedLook = LascaExport.look(c, state.settings, exportCaptions()); })()`);
    await app.evaluate(`document.querySelector(".clip.sel .restore").click()`);
    card = await app.evaluate(CARD);
    assert.deepEqual([card.chips, card.dur, card.marks], [[], "20 s", 0]);
    assert.deepEqual(await app.evaluate(`selectedClip().removed`), []);
    assert.equal(await app.evaluate(`selectedClip().status`), null, "a exportação de antes ficou desatualizada");
    t.noErrors(app);
  },
};
