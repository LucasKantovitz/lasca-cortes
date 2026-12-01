// The "Duas pessoas" preview shows captions from a .srt file, like the export does (review of
// tickets 08 and 09). Run through scripts/check-app.js (flow "srt").
const assert = require("node:assert/strict");
const fs = require("node:fs");

module.exports = {
  name: "srt",
  title: "Prévia com legenda .srt",
  fixtures: ["duas"],
  async run(t) {
    const srt = t.file("legenda.srt");
    fs.writeFileSync(srt, "1\n00:00:02,000 --> 00:00:08,000\nA gente mudou de casa trezentas e trinta vezes\n", "utf8");
    const app = await t.launch();
    await t.open(app, t.fixture("duas"));
    await app.evaluate(`(() => {
      state.settings.srtFile = ${JSON.stringify(srt)};
      state.settings.captionSource = "file";
      updateCaptionSource();
      const c = newClip(0, Math.min(state.video.duration, 9), { manual: true, framing: "duas" });
      state.clips.push(c); state.selected = c.id; renderAll();
    })()`);
    await app.waitFor(`!!pairOf(selectedClip()) && fileCues.cues.length > 0`, { timeoutMs: 60_000, what: "a trilha e as falas do .srt" });
    await app.evaluate(`seek(5)`);
    await t.sleep(800);
    const res = await app.evaluate(`({ caption: captionAt(5), cues: fileCues.cues.length, canvas: !document.getElementById("pair-preview").hidden })`);
    t.note("prévia:", JSON.stringify(res));
    assert.ok(res.canvas, "a prévia vertical aparece");
    assert.match(res.caption ?? "", /trezentas/, "a prévia mostra a legenda do arquivo .srt");
    await app.shot(t.file("previa-srt.png"));
    t.noErrors(app);
  },
};
