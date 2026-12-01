// Preferences survive a restart (ticket 02): defaults without a file, every remembered control
// restored, a corrupt file or invalid values fall back to the defaults, a deleted .srt goes back to
// "Sem legenda", a file saved with a BOM is read. Run through scripts/check-app.js (flow "configuracoes").
const assert = require("node:assert/strict");
const fs = require("node:fs");

const READ = `({
  aspect: document.querySelector("#aspect .on")?.dataset.aspect, quality: document.querySelector("#quality .on")?.dataset.quality,
  style: document.querySelector("#caption-style .on")?.dataset.style, captionSource: document.getElementById("caption-source").value,
  min: document.getElementById("opt-min").value, max: document.getElementById("opt-max").value, count: document.getElementById("opt-count").value,
  scenes: document.getElementById("opt-scenes").checked, model: document.getElementById("opt-model").value, language: document.getElementById("opt-language").value,
  dlQuality: document.getElementById("dl-quality").value, dlTranscribe: document.getElementById("dl-transcribe").checked,
  dlModel: document.getElementById("dl-model").value, dlLanguage: document.getElementById("dl-language").value,
  out: document.getElementById("out-path").textContent, dl: dlFolder, tx: txFolder,
})`;

module.exports = {
  name: "configuracoes",
  title: "Configurações lembradas",
  fixtures: [],
  async run(t) {
    const restart = async () => { const app = await t.launch(); const s = await app.evaluate(READ); t.noErrors(app); await app.close(); return s; };
    fs.rmSync(t.settingsFile, { force: true });

    // 1. No file: the defaults.
    const defaults = await restart();
    t.note("padrões:", JSON.stringify(defaults));

    // 2. Change every control like a user, restart, everything is back.
    const srt = t.file("legenda.srt");
    fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:03,000\nOlá\n");
    const outDir = t.file("cortes-personalizados"), dlDir = t.file("baixados-personalizados"), txDir = t.file("transcricoes-personalizadas");
    let app = await t.launch();
    await app.evaluate(`(() => {
      const pick = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event("change", { bubbles: true })); };
      const tick = (id, v) => { const el = document.getElementById(id); el.checked = v; el.dispatchEvent(new Event("change", { bubbles: true })); };
      document.querySelector('#aspect button[data-aspect="1:1"]').click();
      document.querySelector('#quality button[data-quality="alta"]').click();
      document.querySelector('#caption-style button[data-style="palavras"]').click();
      pick("opt-min", "30"); pick("opt-max", "180"); pick("opt-count", "5"); tick("opt-scenes", false);
      pick("opt-model", "base"); pick("opt-language", "en");
      pick("dl-quality", "720"); tick("dl-transcribe", false); pick("dl-model", "tiny"); pick("dl-language", "es");
      state.settings.srtFile = ${JSON.stringify(srt)}; state.settings.captionSource = "file"; updateCaptionSource();
      state.settings.outputDir = ${JSON.stringify(outDir)}; document.getElementById("out-path").textContent = ${JSON.stringify(outDir)};
      dlFolder = ${JSON.stringify(dlDir)}; txFolder = ${JSON.stringify(txDir)};
      savePrefs();
    })()`);
    await t.sleep(800); // the save waits 250 ms after the last change
    const set = await app.evaluate(READ);
    t.noErrors(app);
    await app.close();
    const saved = JSON.parse(fs.readFileSync(t.settingsFile, "utf8"));
    assert.equal(saved.srtFile, srt, "o .srt foi gravado");
    const back = await restart();
    t.note("depois de reiniciar:", JSON.stringify(back));
    assert.deepEqual(back, set, "tudo restaurado depois de reiniciar");
    assert.deepEqual([back.aspect, back.quality, back.style, back.captionSource, back.min, back.max, back.count, back.scenes, back.language, back.dlQuality, back.dlTranscribe, back.dlLanguage, back.out, back.dl, back.tx],
      ["1:1", "alta", "palavras", "file", "30", "180", "5", false, "en", "720", false, "es", outDir, dlDir, txDir]);

    // 3. The .srt was deleted: back to "Sem legenda".
    fs.rmSync(srt);
    const noSrt = await restart();
    assert.equal(noSrt.captionSource, "none", ".srt apagado volta para Sem legenda");

    // 4. The same file saved with a BOM (Notepad, PowerShell) is still read.
    fs.writeFileSync(t.settingsFile, "﻿" + fs.readFileSync(t.settingsFile, "utf8"));
    assert.equal((await restart()).aspect, "1:1", "arquivo com BOM é lido");

    // 5. Corrupt file: the defaults, no error.
    fs.writeFileSync(t.settingsFile, "{ isto não é json");
    assert.deepEqual(await restart(), defaults, "arquivo corrompido abre com os padrões");

    // 6. Values the controls don't offer: each one falls back to its default.
    fs.writeFileSync(t.settingsFile, JSON.stringify({ aspect: "7:3", quality: "ultra", captionStyle: "x", minLength: 999, maxLength: -1, count: 77, model: "inexistente", language: "zz", dlQuality: "8k", dlLanguage: 3 }));
    assert.deepEqual(await restart(), defaults, "valores inválidos caem nos padrões");
  },
};
