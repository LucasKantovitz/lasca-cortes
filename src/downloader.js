// Downloads videos from social networks with yt-dlp (YouTube, Instagram, Facebook, TikTok, X and
// the other sites yt-dlp supports). Only public posts: there is no login or cookie support.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { run, FFMPEG } = require("./media");
const paths = require("./paths");
const { canceled } = require("./jobs");

// The installed app runs its own copy of the Baixador in Lasca\Dados, which "Atualizar o baixador"
// updates (ticket 29). From the code, the winget one: winget puts yt-dlp on the user PATH, but an app
// started before an install or update won't see it.
function findYtDlp() {
  if (process.env.LASCA_YTDLP) return process.env.LASCA_YTDLP;
  if (paths.INSTALLED) return paths.baixador;
  const pkgs = path.join(os.homedir(), "AppData", "Local", "Microsoft", "WinGet", "Packages");
  try {
    for (const dir of fs.readdirSync(pkgs)) {
      if (!dir.startsWith("yt-dlp.yt-dlp_")) continue;
      const exe = path.join(pkgs, dir, "yt-dlp.exe");
      if (fs.existsSync(exe)) return exe;
    }
  } catch { /* not a winget install */ }
  return "yt-dlp";
}
const YTDLP = findYtDlp();
// Only the installed app's copy is updated by the button; winget's is updated with winget.
const UPDATABLE = YTDLP === paths.baixador;

// A yt-dlp that hangs is stopped: left running, it keeps whatever it inherited from the app (once,
// the test window's DevTools port) after the app closes.
const version = async (exe, signal = AbortSignal.timeout(20_000)) => (await run(exe, ["--version"], { signal })).trim();

// yt-dlp's versions are dates, sometimes with a fourth part: 2026.10.26, 2026.10.26.1.
function newerVersion(a, b) {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

// Copies the Baixador the installer brought to Lasca\Dados when there is no copy yet (or it doesn't
// run), or when a new installer brought a newer one. A copy the user updated past it stays.
async function prepareCopy(bundled, copy, versionOf = version) {
  let current = null;
  try { current = fs.existsSync(copy) ? await versionOf(copy) : null; } catch { /* a broken copy is replaced */ }
  if (current && !newerVersion(await versionOf(bundled), current)) return;
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(bundled, copy);
}
let ready = null;
const prepared = () => (ready ??= UPDATABLE
  ? prepareCopy(paths.tool("yt-dlp"), YTDLP).catch((e) => {
    ready = null;
    throw new Error(`Não consegui preparar o baixador em ${path.dirname(YTDLP)}. Confira se o disco tem espaço e abra a Lasca de novo.\n\n${e.message}`);
  })
  : Promise.resolve());

const QUALITY = {
  "1080": "bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b",
  "720": "bv*[height<=720]+ba/b[height<=720]/bv*+ba/b",
  audio: "ba/b",
};

async function checkYtDlp() {
  try {
    await prepared();
  } catch (e) {
    return { ok: false, updatable: UPDATABLE, error: e.message };
  }
  const signal = AbortSignal.timeout(20_000);
  try {
    return { ok: true, updatable: UPDATABLE, version: await version(YTDLP, signal) };
  } catch (e) {
    return { ok: false, updatable: UPDATABLE, error: signal.aborted ? "O yt-dlp não respondeu em 20 s." : e.message.replace("ffmpeg", "yt-dlp") };
  }
}

// "Atualizar o baixador": yt-dlp -U on the installed app's copy, only when the user asks. Whether it
// updated is read from the version before and after, not from yt-dlp's wording or exit code.
async function updateYtDlp() {
  if (!UPDATABLE) return { ok: false, error: "Rodando pelo código, o yt-dlp é o do winget: atualize com winget upgrade yt-dlp.yt-dlp." };
  const signal = AbortSignal.timeout(180_000);
  try {
    await prepared();
    const before = await version(YTDLP);
    let failure = null;
    await run(YTDLP, ["-U"], { signal }).catch((e) => { failure = e; });
    const after = await version(YTDLP);
    if (after !== before) return { ok: true, version: after, message: `Atualizado para ${after}` };
    if (failure) throw failure;
    return { ok: true, version: after, message: "Já está na versão mais nova" };
  } catch (e) {
    return { ok: false, error: signal.aborted ? updateError("A atualização passou de 3 minutos.", true) : updateError(e.message) };
  }
}

// Like cleanError: a short message, then yt-dlp's text. A connection that failed or hung is the internet.
function updateError(text, hung = false) {
  const offline = hung || OFFLINE.test(text);
  return `${offline ? "Não consegui baixar a versão nova do baixador. Confira a internet e tente de novo." : "Não consegui atualizar o baixador. Veja os detalhes e tente de novo."}\n\n${text.replace(/^.*?ERROR:\s*/s, "").trim()}`;
}

// yt-dlp's last error as a short message in Portuguese, saying what happened and what to do, with
// yt-dlp's own text after a blank line (the page shows the message and keeps the rest under "ver
// detalhes"). The first match wins, so the specific reasons come before the broad ones: YouTube's
// "Video unavailable. This video is private" is private, not missing. The patterns follow yt-dlp's
// real messages, which scripts/unit-check.js keeps.
const ERRORS = [
  [/not currently live/i, "Esse canal não está ao vivo agora. Use o link de um vídeo já gravado."],
  [/live event will begin|Premieres in|upcoming live/i, "Essa transmissão ao vivo ainda não começou. Espere a live acontecer e terminar, e tente de novo."],
  [/live stream recording is not available|\bis (currently )?live\b|live in progress/i, "Essa transmissão ao vivo ainda não terminou. Espere a live acabar e tente de novo."],
  [/geo[- ]?restrict|not available (from|in) your (location|country)|available in your country|blocked in your country|\b451\b/i, "Esse vídeo está bloqueado na sua região: o site não o libera para o seu país."],
  [/\bprivate\b/i, "Esse post é privado. A Lasca só baixa posts públicos."],
  [/not a bot/i, "O site pediu para confirmar que você não é um robô. Espere alguns minutos e tente de novo."],
  [/login|log in|sign in|cookies|members[- ]only|age[- ]restrict|confirm your age|registered users|requires authentication|password/i, "Esse post exige login (por exemplo, por restrição de idade ou por ser só para membros). A Lasca só baixa posts públicos, sem login."],
  [/rate[- ]limit|too many requests|\b429\b/i, "O site limitou os downloads por agora. Espere alguns minutos e tente de novo."],
  [/removed|deleted|terminated|no longer available|taken down/i, "Esse post foi removido: o autor ou o site apagou o vídeo, então não dá mais para baixar."],
  [/Unsupported URL/i, "Esse link não é de um site suportado, ou a página não tem vídeo. Copie o link do próprio post."],
  [/\b404\b|not found|does not exist|Video unavailable|looks truncated|not a valid URL/i, "Não encontrei essa página ou esse vídeo (erro 404). Confira se o link está completo e correto."],
  [/\b403\b|Forbidden/i, "O site recusou o acesso a esse vídeo (erro 403). Tente de novo daqui a pouco; se continuar, o post pode ser restrito."],
  [/getaddrinfo|Failed to resolve|Failed to establish a new connection|WinError 100\d\d|Errno 1100\d|name resolution|timed out|Connection (refused|reset|aborted)|No route to host|network is unreachable|urlopen error/i, "Não consegui me conectar ao site. Confira a internet e tente de novo."],
];
const UNKNOWN = "O download falhou, e não reconheci o motivo. Veja os detalhes e tente de novo.";
const LIVE = ERRORS[2][1];
const OFFLINE = ERRORS.at(-1)[0];
// Signs that the site changed and the Baixador hasn't caught up: yt-dlp itself asks to "Confirm you
// are on the latest version", or fails to read the page or the video's formats.
const OUTDATED = /latest version|yt-dlp -U|Unable to extract|nsig|Signature extraction failed|Requested format is not available/i;
const outdatedHint = (updatable) => (updatable
  ? 'O baixador pode estar desatualizado: clique em "Atualizar o baixador" e tente de novo.'
  : "O baixador pode estar desatualizado: atualize com winget upgrade yt-dlp.yt-dlp e tente de novo.");
function cleanError(text, updatable = UPDATABLE) {
  const lines = text.split(/\r?\n/).filter((l) => l.includes("ERROR"));
  const msg = (lines.pop() || text).replace(/^.*?ERROR:\s*/, "").trim();
  const known = ERRORS.find(([re]) => re.test(msg));
  const hint = OUTDATED.test(msg) ? ` ${outdatedHint(updatable)}` : "";
  return `${known ? known[1] : UNKNOWN}${hint}\n\n${msg}`;
}

// yt-dlp downloads a live stream that is still going until it ends, which may take hours, so the
// download stops as soon as yt-dlp says the post is live now.
function liveError(meta) {
  return meta?.live_status === "is_live" || meta?.is_live === true
    ? `${LIVE}\n\nO yt-dlp informou que ${meta.webpage_url || "o post"} está ao vivo agora (live_status: is_live).`
    : null;
}

// Calls back with { stage, progress, meta } and resolves with { file, meta }.
async function download(url, { outputDir, quality = "1080" }, onProgress, signal) {
  fs.mkdirSync(outputDir, { recursive: true });
  let meta = null;
  let file = null;
  let part = 0; // video and audio come as separate downloads before merging
  let live = null;
  const stop = new AbortController(); // the user's cancel, or a live stream
  signal?.addEventListener("abort", () => stop.abort(), { once: true });

  const args = [
    "--no-playlist", "--newline", "--progress", "--no-colors", "--encoding", "utf-8",
    // The installed app has no FFmpeg on PATH: the Baixador merges video and audio with the one it came with.
    ...(paths.INSTALLED ? ["--ffmpeg-location", FFMPEG] : []),
    "-f", QUALITY[quality] ?? QUALITY["1080"],
    ...(quality === "audio" ? ["-x", "--audio-format", "m4a"] : ["--merge-output-format", "mp4"]),
    "-o", path.join(outputDir, "%(title).80B [%(id)s].%(ext)s"),
    "--print", "before_dl:LASCA_META %(.{title,uploader,extractor_key,duration,thumbnail,webpage_url,live_status,is_live})j",
    "--print", "after_move:LASCA_FILE %(filepath)s",
    "--progress-template", "download:LASCA_PROG %(progress._percent_str)s",
    "--", url,
  ];

  await prepared(); // its error is already in Portuguese
  try {
    await run(YTDLP, args, {
      signal: stop.signal,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
      onStdoutLine: (line) => {
        if (line.startsWith("LASCA_META ")) {
          try { meta = JSON.parse(line.slice(11)); } catch { /* keep going without metadata */ }
          if ((live = liveError(meta))) return stop.abort();
          onProgress({ stage: "Baixando", progress: 0, meta });
        } else if (line.startsWith("LASCA_PROG ")) {
          const p = parseFloat(line.slice(11)) / 100;
          if (Number.isNaN(p)) return;
          if (p >= 0.999) part++;
          onProgress({ stage: part > 0 && p < 0.999 ? "Baixando áudio" : "Baixando", progress: Math.min(1, p), meta });
        } else if (line.startsWith("LASCA_FILE ")) {
          file = line.slice(11).trim();
        } else if (/\[(Merger|ExtractAudio|VideoConvertor)\]/.test(line)) {
          onProgress({ stage: "Juntando vídeo e áudio", progress: 1, meta });
        }
      },
    });
  } catch (e) {
    if (signal?.aborted) throw canceled();
    if (live) throw new Error(live);
    throw new Error(cleanError(e.message));
  }
  if (!file || !fs.existsSync(file)) throw new Error("O yt-dlp terminou, mas não encontrei o arquivo baixado.");
  return { file, meta };
}

module.exports = { checkYtDlp, updateYtDlp, download, YTDLP, cleanError, liveError, newerVersion, prepareCopy };
