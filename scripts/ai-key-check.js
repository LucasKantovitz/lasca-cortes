// The API key in "Configurações" (ticket 03), against the mock API only: a wrong key is not saved, a key
// that can't be checked is saved encrypted with a warning, it survives a restart, "Testar chave" and
// "Remover" work, and the key never reaches the page. Run through scripts/check-app.js (flow "chave").
const assert = require("node:assert/strict");
const fs = require("node:fs");

const KEY = "sk-ant-api03-chave-de-teste-falsa-0000-abcd";
const UI = `({
  dot: !document.getElementById("ai-dot").hidden, state: document.getElementById("ai-state").textContent,
  hint: document.getElementById("key-hint").textContent, form: !document.getElementById("key-form").hidden,
  status: document.getElementById("key-status").textContent, saveDisabled: document.getElementById("key-save").disabled,
  leakedToRenderer: JSON.stringify(prefs).includes("apiKey") || document.documentElement.outerHTML.includes(${JSON.stringify(KEY)}),
})`;

module.exports = {
  name: "chave",
  title: "Chave de API",
  fixtures: [],
  async run(t) {
    const stored = () => { try { return JSON.parse(fs.readFileSync(t.settingsFile, "utf8")); } catch { return {}; } };
    const openDialog = (app) => app.evaluate(`document.getElementById("btn-settings").click()`);
    const save = async (app) => {
      await openDialog(app);
      await app.evaluate(`(() => { const i = document.getElementById("key-input"); i.value = ${JSON.stringify(KEY)}; i.dispatchEvent(new Event("input")); })()`);
      const before = await app.evaluate(UI);
      assert.ok(before.saveDisabled, "Salvar fica desligado antes de aceitar o aviso");
      await app.evaluate(`(() => { const c = document.getElementById("key-consent"); c.checked = true; c.dispatchEvent(new Event("change")); document.getElementById("key-save").click(); })()`);
      await app.waitFor(`document.getElementById("key-save").textContent !== "Testando…" && document.getElementById("key-status").textContent !== ""`, { timeoutMs: 30_000, what: "o teste da chave terminar" });
      return app.evaluate(UI);
    };
    const click = async (app, id) => {
      await app.evaluate(`document.getElementById("key-status").textContent = ""; document.getElementById(${JSON.stringify(id)}).click()`);
      await app.waitFor(`!["", "Testando…"].includes(document.getElementById("key-status").textContent)`, { timeoutMs: 30_000, what: `${id} responder` });
      return app.evaluate(UI);
    };

    // 1. The API says the key is wrong (401): nothing is stored.
    t.mock.mode = "401";
    let app = await t.launch();
    let ui = await save(app);
    t.note("chave recusada:", ui.status);
    assert.match(ui.status, /Chave inválida/);
    assert.ok(!ui.dot && !stored().apiKeyEnc, "chave recusada não é gravada");
    t.noErrors(app);
    await app.close();

    // 2. The API can't be reached: saved, encrypted, with a warning.
    app = await t.launch({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9" });
    ui = await save(app);
    t.note("sem conexão:", ui.status);
    assert.match(ui.status, /conex/i);
    assert.ok(ui.dot, "IA ligada");
    const raw = fs.readFileSync(t.settingsFile, "utf8");
    assert.ok(stored().apiKeyEnc && !raw.includes(KEY) && !raw.includes("chave-de-teste"), "gravada criptografada, sem o texto puro");
    await app.close();

    // 3. After a restart the key is still there; "Testar chave" asks the (mock) API.
    t.mock.mode = "ok";
    app = await t.launch();
    await openDialog(app);
    ui = await app.evaluate(UI);
    t.note("depois de reiniciar:", JSON.stringify({ dot: ui.dot, hint: ui.hint, state: ui.state }));
    assert.ok(ui.dot && ui.hint.includes("abcd") && !ui.hint.includes("chave-de-teste"), "dica da chave, sem a chave inteira");
    const okTest = await click(app, "key-test");
    t.note("testar (API ok):", okTest.status);
    assert.doesNotMatch(okTest.status, /inválida|conex/i);
    t.mock.mode = "401";
    const badTest = await click(app, "key-test");
    t.note("testar (401):", badTest.status);
    assert.match(badTest.status, /Chave inválida/);
    assert.ok(!badTest.leakedToRenderer, "a chave nunca chega à página");

    // 4. "Remover": the file loses the key, and the AI stays off after a restart.
    await app.evaluate(`document.getElementById("key-remove").click()`);
    await app.waitFor(`document.getElementById("ai-dot").hidden`, { timeoutMs: 10_000, what: "a IA desligar" });
    assert.ok(!stored().apiKeyEnc, "Remover apaga apiKeyEnc");
    t.noErrors(app);
    await app.close();
    app = await t.launch();
    assert.ok(!(await app.evaluate(UI)).dot, "IA continua desligada depois de reiniciar");
    t.noErrors(app);
    t.mock.mode = "ok";
    assert.ok(t.mock.requests.every((r) => r.method === "GET"), "testar a chave só consulta o modelo (sem tokens)");
  },
};
