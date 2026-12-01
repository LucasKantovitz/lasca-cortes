// Exporting over a file already there (ticket 44) on a synthetic video: the first export asks nothing;
// exporting the same clip again asks, lists the file and, on "Cancelar" or Esc, writes nothing, while
// the editor's shortcuts stay off; on "Substituir" it writes the file again; a clip without text removes
// the .txt an earlier export left; a clip with a new name exports without asking. Run through
// scripts/check-app.js (flow "sobrescrever").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exported = `!state.busy.exporting && state.clips.every((c) => !c.enabled || c.status === "done")`;

module.exports = {
  name: "sobrescrever",
  title: "Avisar antes de sobrescrever",
  fixtures: ["energia"],
  async run(t) {
    const video = t.file("episodio.mp4");
    const out = t.file("saida");
    fs.copyFileSync(t.fixture("energia"), video);
    const app = await t.launch();
    await t.open(app, video);
    await app.evaluate(`(() => {
      state.settings.outputDir = ${JSON.stringify(out)};
      const c = newClip(2, 5, { manual: true, title: "Tema", framing: "manual" });
      state.clips.push(c); select(c.id); renderAll();
    })()`);
    const file = path.join(out, "episodio - Tema - 9x16.mp4");
    const click = `document.getElementById("btn-export").click()`;
    const asking = `document.getElementById("overwrite").open`;
    const key = async (key, code, keyCode) => {
      for (const type of ["keyDown", "keyUp"]) await app.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode });
    };
    const nothingExported = async (how) => {
      await sleep(1000);
      assert.equal(await app.evaluate(`state.busy.exporting || state.clips[0].status === "done"`), false, `${how} não exporta`);
      assert.equal(fs.statSync(file).mtimeMs, first, `${how}: o arquivo não mudou`);
    };

    // First time: nothing there, nothing asked.
    await app.evaluate(click);
    await app.waitFor(`state.busy.exporting`, { timeoutMs: 10_000, what: "a exportação começar" });
    assert.equal(await app.evaluate(asking), false, "a primeira exportação não pergunta");
    await app.waitFor(exported, { timeoutMs: 120_000, what: "exportar" });
    assert.ok(fs.existsSync(file), "o arquivo foi gravado");
    const first = fs.statSync(file).mtimeMs;

    // Again, then "Cancelar": the dialog lists the file and nothing is exported.
    await app.evaluate(`state.clips[0].status = null; ${click}`);
    await app.waitFor(asking, { timeoutMs: 10_000, what: "a pergunta aparecer" });
    assert.deepEqual(await app.evaluate(`[...document.querySelectorAll("#overwrite-list li")].map((li) => li.textContent)`), ["episodio - Tema - 9x16.mp4"]);
    assert.equal(await app.evaluate(`document.getElementById("overwrite-title").textContent`), "Substituir arquivo?");
    // The editor's shortcuts are off under the question: Delete would remove the clip being exported.
    await key("Delete", "Delete", 46);
    assert.equal(await app.evaluate(`state.clips.length`), 1, "Delete com a pergunta aberta não apaga o corte");
    await app.evaluate(`document.getElementById("overwrite-cancel").click()`);
    await app.waitFor(`!${asking}`, { timeoutMs: 5_000, what: "a pergunta fechar" });
    await nothingExported("cancelar");

    // Again, then Esc: the same as "Cancelar".
    await app.evaluate(click);
    await app.waitFor(asking, { timeoutMs: 10_000, what: "a pergunta aparecer" });
    await key("Escape", "Escape", 27);
    await app.waitFor(`!${asking}`, { timeoutMs: 5_000, what: "Esc fechar a pergunta" });
    await nothingExported("Esc");

    // Again, then "Substituir": the file is written again.
    await app.evaluate(click);
    await app.waitFor(asking, { timeoutMs: 10_000, what: "a pergunta aparecer" });
    await app.evaluate(`document.getElementById("overwrite-ok").click()`);
    await app.waitFor(`state.busy.exporting`, { timeoutMs: 10_000, what: "a exportação começar" });
    await app.waitFor(exported, { timeoutMs: 120_000, what: "exportar" });
    assert.ok(fs.statSync(file).mtimeMs > first, "o arquivo foi regravado");

    // No title, description or hashtags: the .txt an earlier export of that name left is removed.
    const plain = path.join(out, "episodio - corte 01 - 9x16");
    fs.copyFileSync(file, `${plain}.mp4`);
    fs.writeFileSync(`${plain}.txt`, "Título:\nTexto antigo\n");
    await app.evaluate(`(() => { const c = selectedClip(); c.title = ""; c.status = null; renderAll(); })()`);
    await app.evaluate(click);
    await app.waitFor(asking, { timeoutMs: 10_000, what: "a pergunta aparecer" });
    await app.evaluate(`document.getElementById("overwrite-ok").click()`);
    await app.waitFor(`state.busy.exporting`, { timeoutMs: 10_000, what: "a exportação começar" });
    await app.waitFor(exported, { timeoutMs: 120_000, what: "exportar" });
    assert.equal(fs.existsSync(`${plain}.txt`), false, "o .txt antigo saiu junto com o vídeo antigo");

    // A new name: exported without asking.
    await app.evaluate(`(() => { const c = selectedClip(); c.title = "Outro"; c.status = null; renderAll(); })()`);
    await app.evaluate(click);
    await app.waitFor(`state.busy.exporting`, { timeoutMs: 10_000, what: "a exportação começar" });
    assert.equal(await app.evaluate(asking), false, "um nome novo não pergunta");
    await app.waitFor(exported, { timeoutMs: 120_000, what: "exportar" });
    assert.ok(fs.existsSync(path.join(out, "episodio - Outro - 9x16.mp4")));
    t.noErrors(app);
  },
};
