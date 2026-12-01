// Post texts from the AI (ticket 05), against the mock API: title, description and normalised hashtags
// on the cards, "Copiar descrição" with the edited text, and an export that writes the .mp4 and the .txt
// (and no .txt for a manual clip without texts). Run through scripts/check-app.js (flow "ia-textos").
const assert = require("node:assert/strict");
const fs = require("node:fs");

module.exports = {
  name: "ia-textos",
  title: "Textos do post (API simulada)",
  fixtures: ["fala-ia", "whisper"],
  async run(t) {
    const out = t.file("cortes");
    const app = await t.launch();
    await app.evaluate(`api.saveApiKey("sk-ant-api03-chave-de-teste-falsa-0000-abcd").then(refreshAi)`);
    await t.open(app, t.fixture("fala-ia"));
    await app.evaluate(`document.getElementById("opt-model").value = "base"; document.getElementById("opt-min").value = "10"; document.getElementById("opt-max").value = "30"; document.getElementById("btn-analyze").click()`);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 400_000, what: "a busca terminar" });
    const clips = await app.evaluate(`state.clips.filter(c => c.source === "ia").map(c => ({ rank: c.rank, title: c.title, description: c.description, hashtags: c.hashtags }))`);
    t.note("cortes:", JSON.stringify(clips));
    assert.equal(clips.length, 2);
    assert.ok(clips.every((c) => c.title && c.description && c.hashtags.length), "título, descrição e hashtags em cada corte");
    assert.equal(clips[0].hashtags, "#NomadeDigital #viagem #trabalhoremoto", "hashtags normalizadas");
    const card = await app.evaluate(`(() => { const li = document.querySelector(".clip.sel"); return { title: li.querySelector(".title").value, description: li.querySelector(".description").value, hashtags: li.querySelector(".hashtags").value, postVisible: getComputedStyle(li.querySelector(".post")).display !== "none" }; })()`);
    assert.ok(card.postVisible && card.title === clips[0].title && card.description === clips[0].description, "o card selecionado mostra os textos");

    // Edit like a user, then copy.
    await app.evaluate(`(() => { const t = document.querySelector(".clip.sel .description"); t.value = "Descrição editada pelo usuário."; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    const copied = await app.evaluate(`postText(selectedClip())`);
    assert.equal(copied, "Descrição editada pelo usuário.\n\n#NomadeDigital #viagem #trabalhoremoto");
    await app.evaluate(`document.getElementById("toast").textContent = ""; document.querySelector(".clip.sel .copy-post").click()`);
    const toast = await app.waitFor(`document.getElementById("toast").textContent`, { timeoutMs: 5000, what: "a confirmação de cópia" });
    t.note("copiar:", toast);
    await app.shot(t.file("textos.png"));

    // Export the AI clip (edited texts) and a manual clip with empty texts, through the same IPC as the button.
    const results = await app.evaluate(`(async () => {
      const ai = selectedClip();
      const manual = newClip(1, 12, { manual: true });
      const list = [ai, manual].map(({ id, start, end, title, focus, description, hashtags }) => ({ id, start, end, title, focus, description, hashtags }));
      return api.exportClips({ source: state.video.path, clips: list, settings: { aspect: "9:16", quality: "rapida", outputDir: ${JSON.stringify(out)}, captionStyle: "curtas", srtPath: null } });
    })()`);
    t.note("exportação:", JSON.stringify(results));
    const files = fs.readdirSync(out);
    t.note("arquivos:", files.join(", "));
    const mp4 = files.filter((f) => f.endsWith(".mp4")), txt = files.filter((f) => f.endsWith(".txt"));
    assert.equal(mp4.length, 2, "dois vídeos");
    assert.equal(txt.length, 1, "um .txt, só do corte com textos");
    const text = fs.readFileSync(`${out}/${txt[0]}`, "utf8");
    assert.ok(text.includes(`Título:`) && text.includes(clips[0].title) && text.includes("Descrição editada pelo usuário.") && text.includes("#NomadeDigital #viagem #trabalhoremoto"), ".txt com título, descrição editada e hashtags");
    const schema = t.mock.requests.find((r) => r.method === "POST").body.output_config.format.schema;
    assert.deepEqual([...schema.properties.clips.items.required].sort(), ["description", "first_cue", "hashtags", "hook_first_cue", "hook_last_cue", "last_cue", "reason", "title"]);
    assert.equal(t.mock.requests.filter((r) => r.method === "POST").length, 1, "uma chamada só");
    t.noErrors(app);
  },
};
