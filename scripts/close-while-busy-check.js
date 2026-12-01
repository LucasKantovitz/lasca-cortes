// Closing the window while a clip is being exported: the app quits cleanly. Before the fix, FFmpeg's
// progress lines kept arriving after the window was gone, `send` threw "Object has been destroyed" and
// Windows showed "A JavaScript error occurred in the main process", which kept the app open behind
// that dialog. Run through scripts/check-app.js (flow "fechar").
const assert = require("node:assert/strict");

module.exports = {
  name: "fechar",
  title: "Fechar no meio da exportação",
  fixtures: ["tom"],
  async run(t) {
    const app = await t.launch();
    await t.open(app, t.fixture("tom"));
    // A 60 s clip framed by hand (no face pass), in high quality: FFmpeg runs for a few seconds.
    await app.evaluate(`(() => {
      document.getElementById("opt-min").value = "60"; seek(0); addManualClip();
      setFraming(selectedClip(), "manual");
      state.settings.outputDir = ${JSON.stringify(t.file("saida"))}; state.settings.quality = "alta";
      document.getElementById("btn-export").click();
    })()`);
    await app.waitFor(`parseFloat(document.querySelector("#export-progress i").style.width) > 0`, { timeoutMs: 60_000, what: "a exportação começar a avançar" });
    // The window closes (the user's X); the page goes away with it, so the call may not answer.
    await app.evaluate(`setTimeout(() => window.close(), 50), true`).catch(() => {});
    const quit = await app.waitExit(15_000);
    const output = app.output.join("");
    t.note("saída do app:", JSON.stringify(output.slice(-400)));
    assert.doesNotMatch(output, /Object has been destroyed|Uncaught Exception/, "nenhum erro no processo principal");
    assert.ok(quit, "o app fechou sozinho (sem janela de erro prendendo)");
  },
};
