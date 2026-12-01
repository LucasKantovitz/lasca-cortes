// Checks the installer end to end (ticket 28), only when asked: npm run check:instalador
// 1. builds it (scripts/build-installer.js);
// 2. installs it silently into a test folder, mapped to a drive letter of its own (subst), so the
//    installed app's <drive>\Lasca (exported clips, Lasca\Dados) is inside the test folder too;
// 3. opens the installed Lasca and checks: FFmpeg ready with captions (the whisper filter), the
//    Baixador's version and its copy in Lasca\Dados, "Atualizar o baixador" (goes to GitHub), "Lasca
//    <version> · instalada" in the settings, a video opening, a preference saved in Lasca\Dados;
// 4. uninstalls it silently and checks that the program is gone and Lasca\Dados stayed.
//   npm run check:instalador -- --keep   keeps the test folder
// It refuses to run where a real Lasca is installed: the test install would replace it.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { build } = require("./build-installer");
const { launch, sleep } = require("./lib/devtools");

const ROOT = path.join(__dirname, "..");
const keep = process.argv.includes("--keep");
const DIR = path.join(ROOT, "cache", `instalador-teste-${new Date().toISOString().replace(/[:.]/g, "-")}`);

function installedLasca() {
  const r = spawnSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "/s", "/f", "Lasca", "/d"], { encoding: "utf8" });
  return /DisplayName\s+REG_SZ\s+Lasca\b/.test(r.stdout ?? "");
}

// A drive letter nobody uses, for `subst`.
function freeLetter() {
  for (const l of "LKJIHGFEMNOPQRSTUVW") if (!fs.existsSync(`${l}:\\`)) return l;
  throw new Error("nenhuma letra de unidade livre para o teste");
}

async function waitFor(cond, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (cond()) return;
  throw new Error(`tempo esgotado esperando ${what}`);
}

(async () => {
  if (installedLasca()) {
    console.error("Há uma Lasca instalada neste usuário: a instalação de teste a substituiria. Desinstale-a antes, ou rode este teste em outro PC.");
    process.exit(2);
  }
  fs.mkdirSync(path.join(DIR, "temp"), { recursive: true });
  const env = { ...process.env, TEMP: path.join(DIR, "temp"), TMP: path.join(DIR, "temp") };
  let drive = null, app = null;
  try {
    const exe = await build({ log: (m) => console.log(`  ${m}`) });

    drive = `${freeLetter()}:`;
    assert.equal(spawnSync("subst", [drive, DIR]).status, 0, `subst ${drive}`);
    const target = `${drive}\\Programa\\Lasca`;
    // NSIS: /S silent, /D the folder (last, no quotes).
    const inst = spawnSync(exe, ["/S", "/currentuser", `/D=${target}`], { env, timeout: 300_000 });
    assert.equal(inst.status, 0, `o instalador terminou com ${inst.status}`);
    const lascaExe = path.join(target, "Lasca.exe");
    await waitFor(() => fs.existsSync(lascaExe), 60_000, "o Lasca.exe instalado");
    for (const tool of ["ffmpeg.exe", "ffprobe.exe", "yt-dlp.exe"]) {
      assert.ok(fs.existsSync(path.join(target, "resources", "ferramentas", tool)), `${tool} veio junto`);
    }
    assert.ok(!fs.readdirSync(path.join(target, "resources", "app", "models")).some((f) => f.startsWith("ggml-")), "os modelos do Whisper ficam de fora");
    console.log(`ok   instalado em ${target}`);

    // No LASCA_USER_DATA: Chromium's profile goes in Lasca\Dados\perfil, as on the user's PC.
    app = await launch({ exe: lascaExe, env: { TEMP: env.TEMP, TMP: env.TMP } });
    await app.waitFor(`document.getElementById("ytdlp-status").className !== "tools" && document.getElementById("about").textContent`, { timeoutMs: 60_000, what: "as ferramentas e a versão" });
    const seen = await app.evaluate(`({ tools: document.getElementById("tools").textContent, ytdlp: document.getElementById("ytdlp-status").textContent,
      about: document.getElementById("about").textContent, out: document.getElementById("out-path").textContent })`);
    console.log(`     ${seen.tools} · ${seen.ytdlp} · ${seen.about} · cortes em ${seen.out}`);
    const { version } = require("../package.json");
    const lascaHome = `${drive}\\Lasca`;
    assert.equal(seen.tools, "FFmpeg pronto", "FFmpeg com o filtro whisper");
    assert.match(seen.ytdlp, /^Baixador \d{4}\.\d{2}\.\d{2}/, "a versão do Baixador");
    assert.equal(seen.about, `Lasca ${version} · instalada · dados em ${lascaHome}\\Dados`);
    assert.equal(seen.out, `${lascaHome}\\Cortes`, "os cortes vão para <disco>\\Lasca\\Cortes");
    // The Baixador runs from its copy in Lasca\Dados, which the button updates (ticket 29). The update
    // goes to GitHub: with no internet it says so in Portuguese, and the copy keeps working.
    const copy = path.join(lascaHome, "Dados", "ferramentas", "yt-dlp.exe");
    assert.ok(fs.existsSync(copy), "o Baixador foi copiado para Lasca\\Dados");
    assert.equal(await app.evaluate(`document.getElementById("ytdlp-update").hidden`), false, "Atualizar o baixador aparece no app instalado");
    await app.evaluate(`setTab("downloads"); document.getElementById("ytdlp-update").click()`);
    const update = await app.waitFor(`!document.getElementById("ytdlp-update").disabled && document.getElementById("ytdlp-update").title`,
      { timeoutMs: 240_000, what: "atualizar o baixador" });
    const after = await app.evaluate(`document.getElementById("ytdlp-status").textContent`);
    console.log(`     Atualizar o baixador: ${update.split("\n\n")[0]} · ${after}`);
    assert.match(update, /^(Atualizado para \d{4}\.\d{2}\.\d{2}|Já está na versão mais nova|Não consegui baixar a versão nova do baixador)/);
    assert.match(after, /^Baixador \d{4}\.\d{2}\.\d{2}/, "o Baixador continua funcionando");
    if (update.startsWith("Atualizado")) assert.equal(after, `Baixador ${update.slice("Atualizado para ".length)}`);
    // Opening a video runs the FFprobe and FFmpeg it came with (probe, frames for the timeline). The
    // video is made by the installed ffmpeg.exe itself, not scripts/lib/fixtures.js, to use it once more.
    const video = path.join(DIR, "teste.mp4");
    assert.equal(spawnSync(path.join(target, "resources", "ferramentas", "ffmpeg.exe"), ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=4",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-shortest", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", video]).status, 0, "vídeo de teste");
    await app.evaluate(`openVideo(${JSON.stringify(video)})`);
    const opened = await app.waitFor(`state.video?.duration > 3 && !document.getElementById("btn-analyze").disabled && state.video.width + "x" + state.video.height`, { timeoutMs: 30_000, what: "o vídeo abrir" });
    assert.equal(opened, "640x360");
    // A preference changed in the app is saved in Lasca\Dados.
    await app.evaluate(`(() => { const s = document.getElementById("opt-count"); s.value = s.options[0].value; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const settings = path.join(lascaHome, "Dados", "settings.json");
    await waitFor(() => fs.existsSync(settings), 10_000, "a preferência salva em Lasca\\Dados");
    assert.ok(fs.existsSync(path.join(lascaHome, "Dados", "perfil")), "o perfil do Chromium fica em Lasca\\Dados");
    await app.close();
    app = null;
    console.log(`ok   app instalado: ferramentas, versão e dados em ${lascaHome}\\Dados`);

    // The uninstaller copies itself to TEMP and returns at once; the files go first, the registry entry after.
    const un = spawnSync(path.join(target, "Uninstall Lasca.exe"), ["/S"], { env, timeout: 120_000 });
    assert.equal(un.status, 0, `o desinstalador terminou com ${un.status}`);
    await waitFor(() => !fs.existsSync(lascaExe) && !installedLasca(), 120_000, "a desinstalação (arquivos e lista de programas)");
    assert.ok(fs.existsSync(settings), "desinstalar não apaga Lasca\\Dados");
    console.log("ok   desinstalado; Lasca\\Dados ficou");
    console.log("\ncheck:instalador passou");
  } catch (e) {
    console.error(`\nFALHOU: ${e.message}`);
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => app.kill());
    if (drive) spawnSync("subst", [drive, "/d"]);
    if (!keep) fs.rmSync(DIR, { recursive: true, force: true });
    else console.log(`pasta do teste: ${DIR}`);
  }
})();
