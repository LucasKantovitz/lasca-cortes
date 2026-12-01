// Button states (ticket 23): pressed, disabled with colours of its own (no see-through yellow) and busy
// (keeps its colour, says what it is doing, aria-busy, then its right label back). Colours are read from
// the computed style, and every state is measured and photographed before anything is asserted, so a
// failing run still leaves all the screenshots. Run through scripts/check-app.js (flow "botoes").
const assert = require("node:assert/strict");

const LOOK = `((id) => { const b = document.getElementById(id), s = getComputedStyle(b);
  return { text: b.textContent.trim(), disabled: b.disabled, busy: b.getAttribute("aria-busy"), bg: s.backgroundColor, color: s.color, opacity: s.opacity, cursor: s.cursor, transform: s.transform };
})`;
const rgb = (hex) => `rgb(${hex.match(/\w\w/g).map((h) => parseInt(h, 16)).join(", ")})`;

module.exports = {
  name: "botoes",
  title: "Estados dos botões",
  fixtures: ["tom", "whisper"],
  async run(t) {
    const app = await t.launch();
    const look = (id) => app.evaluate(`${LOOK}(${JSON.stringify(id)})`);
    await t.open(app, t.fixture("tom"));
    const yellow = rgb(await app.evaluate(`token("--accent")`));
    const seen = {};

    // Pressed: the pointer rests on the button (hover), is held down, then released away from it, so
    // nothing is clicked.
    const press = async (id) => {
      const r = await app.evaluate(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y });
      await t.sleep(300);
      const hover = await look(id);
      await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.x, y: r.y, button: "left", clickCount: 1 });
      await t.sleep(300);
      const held = await look(id);
      await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 400, button: "left" });
      await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 5, y: 400, button: "left", clickCount: 1 });
      await t.sleep(300);
      return { hover, held };
    };
    await app.evaluate(`window.clicksSeen = 0; for (const id of ["btn-analyze", "btn-transcribe"]) document.getElementById(id).addEventListener("click", () => window.clicksSeen++, true)`);
    seen.pressed = await press("btn-analyze");
    seen.pressedGhost = await press("btn-transcribe");
    seen.clicksByPress = await app.evaluate(`window.clicksSeen`);

    // Disabled.
    await app.evaluate(`document.getElementById("btn-analyze").disabled = true; document.getElementById("btn-transcribe").disabled = true`);
    await t.sleep(300); // the colour change takes .15 s
    seen.off = await look("btn-analyze");
    seen.offGhost = await look("btn-transcribe");
    await app.shot(t.file("1-desativados.png"));
    await app.evaluate(`document.getElementById("btn-analyze").disabled = false; document.getElementById("btn-transcribe").disabled = false`);

    // Busy: "Encontrar momentos". The AI is turned on midway (as if the key were saved during the
    // search): the label it comes back with must be the new one.
    // The search on a synthetic video can end within a second, so everything up to the relabel happens
    // in one go; the screenshot of a busy button is the transcription's, below.
    await t.sleep(300); // the colours settled after the disabled step
    [seen.busy, seen.relabelled] = await app.evaluate(`(() => {
      document.getElementById("btn-analyze").click();
      const busy = ${LOOK}("btn-analyze");
      state.ai.hasKey = true; renderAi(); state.ai.hasKey = false;
      return [busy, ${LOOK}("btn-analyze")];
    })()`);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 120_000, what: "a busca terminar" });
    seen.done = await look("btn-analyze");
    await app.evaluate(`renderAi()`);
    seen.reset = await look("btn-analyze");

    // "Gerar legendas": the same, cancelled at once.
    // Opening a video turns "Gerar legendas" on (setEnabled): while it works, that must not happen.
    [seen.transcribing, seen.transcribeTurnedOn] = await app.evaluate(`(() => {
      const btn = document.getElementById("btn-transcribe");
      document.getElementById("opt-model").value = "base"; btn.click();
      const busy = ${LOOK}("btn-transcribe");
      setEnabled(btn, true);
      return [busy, !btn.disabled];
    })()`);
    await app.shot(t.file("2-gerando-legendas.png"));
    await app.evaluate(`document.getElementById("btn-cancel-transcribe").click()`);
    await app.waitFor(`!document.getElementById("btn-transcribe").disabled`, { timeoutMs: 120_000, what: "a transcrição parar" });
    seen.transcribeBack = await look("btn-transcribe");

    // The settings: "Salvar e testar" starts disabled (no key typed).
    await app.evaluate(`document.getElementById("btn-settings").click()`);
    await t.sleep(400);
    seen.save = await look("key-save");
    await app.shot(t.file("3-salvar-desativado.png"));
    // While "Testando…", typing in the key field or ticking the consent must not turn it back on.
    seen.saveTurnedOn = await app.evaluate(`(() => {
      const btn = document.getElementById("key-save");
      document.getElementById("key-input").value = "sk-ant-teste"; document.getElementById("key-consent").checked = true;
      setBusy(btn, "Testando…"); updateKeySave();
      const on = !btn.disabled;
      setBusy(btn, null); document.getElementById("key-input").value = ""; document.getElementById("key-consent").checked = false; updateKeySave();
      return on;
    })()`);
    await app.evaluate(`document.getElementById("settings-close").click()`);
    for (const [k, v] of Object.entries(seen)) t.note(`${k}:`, JSON.stringify(v));

    const { pressed, pressedGhost, off, offGhost, busy, relabelled, done, reset, transcribing, transcribeBack, save } = seen;
    assert.notEqual(pressed.held.bg, pressed.hover.bg, "o amarelo escurece ao apertar");
    assert.match(pressed.held.transform, /^matrix\(1, 0, 0, 1, 0, 1\)$/, "e desce 1 px");
    assert.notEqual(pressedGhost.held.bg, pressedGhost.hover.bg, "o botão neutro também muda ao apertar");
    assert.equal(seen.clicksByPress, 0, "soltar fora do botão não clica");

    const offText = rgb(await app.evaluate(`token("--off")`));
    for (const s of [off, offGhost, save]) {
      assert.equal(s.opacity, "1", "desativado não fica transparente");
      assert.equal(s.cursor, "default");
      assert.equal(s.color, offText, "desativado tem o texto apagado");
    }
    assert.equal(seen.transcribeTurnedOn, false, "abrir um vídeo não religa Gerar legendas no meio da transcrição");
    assert.equal(seen.saveTurnedOn, false, "digitar a chave não religa Salvar e testar no meio do teste");
    assert.notEqual(off.bg, yellow, "o amarelo desativado não é amarelo");
    assert.notEqual(save.bg, yellow, "Salvar e testar desativado não é amarelo");
    assert.equal(save.disabled, true);

    assert.deepEqual([busy.text, busy.busy, busy.disabled], ["Encontrando momentos…", "true", true], "trabalhando: diz o que faz, e um segundo clique não faz nada");
    assert.deepEqual([busy.bg, busy.opacity, busy.cursor], [yellow, "1", "progress"], "trabalhando continua amarelo");
    assert.equal(relabelled.text, "Encontrando momentos…", "trocar o rótulo no meio não apaga o trabalhando");
    assert.deepEqual([done.text, done.busy, done.disabled], ["Encontrar momentos com IA", null, false], "volta com o rótulo novo");
    assert.equal(reset.text, "Encontrar momentos");

    assert.deepEqual([transcribing.text, transcribing.busy, transcribing.disabled, transcribing.opacity], ["Gerando legendas…", "true", true, "1"]);
    assert.deepEqual([transcribeBack.text, transcribeBack.busy], ["Gerar legendas", null]);
    t.noErrors(app);
  },
};
