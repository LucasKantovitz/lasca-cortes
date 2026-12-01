// The one way the checks start Lasca and talk to it: Electron with --remote-debugging-port, driven over
// the DevTools protocol. Waits for the port to be free before starting (a window from the previous
// check may still be closing), retries the connection until the page is up and ready, and makes sure
// the app is gone (and the port free again) when it closes.
//   const app = await launch({ env });        // or: await connect() to a Lasca you started yourself
//   await app.evaluate(`openVideo(${JSON.stringify(file)})`); await app.close();
// PORT is the checks' own. A Lasca driven by hand and left open for the user (a throwaway script making
// their clips) uses HAND_PORT, so it never holds the port `npm run check:app` needs.
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { whoHolds } = require("./processes");

const ROOT = path.join(__dirname, "..", "..");
const ELECTRON = path.join(ROOT, "node_modules", "electron", "dist", process.platform === "win32" ? "electron.exe" : "electron");
const PORT = 9334;
const HAND_PORT = 9335;
// A test window covered by other windows must keep painting: the checks wait on video "seeked" events
// and requestAnimationFrame, which Chromium pauses for hidden or occluded windows.
const NO_THROTTLE = ["--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-features=CalculateNativeWinOcclusion"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves true once nothing accepts connections on the port any more.
function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
  });
}
async function waitPortFree(port = PORT, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (await portInUse(port)) {
    if (Date.now() > until) throw new Error(`a porta ${port} continua ocupada: feche a Lasca que está aberta com depuração (${whoHolds(port)})`);
    await sleep(250);
  }
}

// One DevTools session on the Lasca page. Every call has a timeout, and a dropped socket fails the
// pending calls instead of hanging them.
function session(ws) {
  let id = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id).resolve(msg); pending.delete(msg.id); }
    if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") errors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
  });
  ws.addEventListener("close", () => {
    for (const p of pending.values()) p.reject(new Error("a conexão com o app caiu"));
    pending.clear();
  });
  const send = (method, params = {}, timeoutMs = 60_000) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error("a conexão com o app está fechada"));
    const i = ++id;
    const timer = setTimeout(() => { pending.delete(i); reject(new Error(`${method} sem resposta em ${timeoutMs / 1000} s`)); }, timeoutMs);
    pending.set(i, { resolve: (msg) => { clearTimeout(timer); msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  // Runs an expression in the page (top-level promises are awaited) and returns its value; a page
  // exception becomes a thrown error.
  const evaluate = async (expr, timeoutMs = 180_000) => {
    const res = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value;
  };
  // Polls an expression until it is truthy; returns its value.
  const waitFor = async (expr, { timeoutMs = 120_000, everyMs = 250, what = expr } = {}) => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const v = await evaluate(expr);
      if (v) return v;
      if (Date.now() > until) throw new Error(`esperou ${timeoutMs / 1000} s e não aconteceu: ${what}`);
      await sleep(everyMs);
    }
  };
  const shot = async (file) => {
    const res = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(file, Buffer.from(res.data, "base64"));
  };
  return { send, evaluate, waitFor, shot, errors, ws };
}

// Connects to the Lasca page on the debugging port, retrying while the app starts. Resolves once the
// page has finished its boot (preferences applied, tools checked).
async function connect({ port = PORT, timeoutMs = 45_000, child } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    if (child && child.exitCode !== null) throw new Error(`o app fechou ao abrir (código ${child.exitCode})`);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
      const page = targets.find((t) => t.type === "page" && /index\.html/.test(t.url));
      if (!page) throw new Error("a página da Lasca ainda não abriu");
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("o WebSocket não abriu")), 5000);
        ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
        ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("erro no WebSocket")); });
      });
      const s = session(ws);
      await s.send("Runtime.enable");
      await s.send("Page.enable");
      await s.waitFor(`typeof prefsReady !== "undefined" && prefsReady && document.getElementById("tools").className !== "tools"`, { timeoutMs: 30_000, what: "o app terminar de abrir" });
      return s;
    } catch (e) {
      last = e;
      await sleep(400);
    }
  }
  throw new Error(`não deu para conectar ao app na porta ${port}: ${last?.message}`);
}

// Starts a Lasca window for testing and connects to it. `env` is merged over this process's environment.
// `exe` starts an installed Lasca (scripts/installer-check.js) instead of the code in this folder.
async function launch({ env = {}, port = PORT, log, exe } = {}) {
  await waitPortFree(port);
  const args = [...(exe ? [] : [ROOT]), `--remote-debugging-port=${port}`, ...NO_THROTTLE];
  const child = spawn(exe ?? ELECTRON, args, { cwd: exe ? path.dirname(exe) : ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const output = [];
  const keep = (b) => { output.push(b.toString()); if (output.length > 200) output.shift(); log?.(b.toString()); };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  const exited = new Promise((r) => child.once("exit", r));
  let s;
  try {
    s = await connect({ port, child });
  } catch (e) {
    await stop(child, exited);
    throw new Error(`${e.message}\n${output.join("").slice(-1500)}`);
  }
  return {
    ...s,
    output,
    // Resolves true once the app quits on its own, false if it still runs after `ms`.
    waitExit: (ms) => Promise.race([exited.then(() => true), sleep(ms).then(() => false)]),
    // Last resort when the run is interrupted.
    kill: () => { if (child.exitCode === null) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" }); },
    // Closes the browser the polite way (pending preference saves get written), then makes sure.
    close: async () => {
      try { await s.send("Browser.close", {}, 5000); } catch { /* already going away */ }
      s.ws.close();
      await stop(child, exited);
      await waitPortFree(port);
    },
  };
}

async function stop(child, exited) {
  const done = await Promise.race([exited.then(() => true), sleep(8000).then(() => false)]);
  if (!done && child.exitCode === null) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    else child.kill("SIGKILL");
    await Promise.race([exited, sleep(5000)]);
  }
}

module.exports = { launch, connect, waitPortFree, portInUse, PORT, HAND_PORT, ELECTRON, sleep };
