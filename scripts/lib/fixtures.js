// Test videos for scripts/check-app.js, cut with FFmpeg from real videos the user keeps in
// <the app's drive>\Lasca\Baixados (read only: never changed, moved or deleted), plus synthetic ones and Windows'
// pt-BR voice for a transcript we control. Each fixture says which source it needs; a missing source
// makes the flows that need it "skipped", not failed. Shots were picked from a face/scene scan of the
// sources (see ticket 16's comments).
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const SOURCES = {
  noticiario: "noticiario.mp4",
  podcast: "podcast.mp4",
  umaPessoa: "uma-pessoa.mp4",
};
const ROOT = path.join(__dirname, "..", "..");
const WHISPER_BASE = path.join(ROOT, "models", "ggml-base.bin");
const ENC = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart"];

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let err = "";
    child.stderr.on("data", (b) => { err = (err + b).slice(-3000); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} saiu com código ${code}: ${err.trim().split(/\r?\n/).slice(-3).join(" | ")}`))));
  });
}
const ffmpeg = (args) => run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);

// Joins pieces of sources into one 1280×720, 30 fps video. Each piece: [source, start, seconds, crop?]
// where crop is "left" or "right": a 960×540 window at the left or right edge, scaled back up, which
// moves a centred face to about 0.67 or 0.33 of the width, like a second camera framing another seat.
async function join(dest, pieces) {
  const inputs = [], chains = [];
  pieces.forEach(([src, ss, t, crop], i) => {
    inputs.push("-ss", String(ss), "-t", String(t), "-i", src);
    const c = crop === "left" ? "crop=960:540:0:90," : crop === "right" ? "crop=960:540:320:90," : "";
    chains.push(`[${i}:v]${c}scale=1280:720,setsar=1,fps=30[v${i}];[${i}:a]aresample=48000,aformat=channel_layouts=stereo[a${i}]`);
  });
  const concat = pieces.map((_, i) => `[v${i}][a${i}]`).join("") + `concat=n=${pieces.length}:v=1:a=1[v][a]`;
  await ffmpeg([...inputs, "-filter_complex", `${chains.join(";")};${concat}`, "-map", "[v]", "-map", "[a]", ...ENC, dest]);
}

// Lines read by Windows' pt-BR voice, with pauses between them, so Whisper gives one cue per line or so.
const SPEECH = [
  "Olá, sejam bem-vindos a mais um episódio do nosso podcast.",
  "Hoje a conversa é sobre trabalhar viajando pelo mundo.",
  "Muita gente acha que é preciso ser rico para viver na estrada.",
  "A nossa convidada mostra que não é bem assim.",
  "Ela já morou em mais de trezentas casas diferentes.",
  "Cada mudança ensinou uma coisa nova sobre desapego.",
  "O primeiro passo foi vender quase tudo o que tinha.",
  "Depois veio a decisão de trabalhar só pela internet.",
  "No começo o dinheiro era curto e o medo era grande.",
  "Com o tempo, ela aprendeu a gastar menos e viver melhor.",
  "A regra principal é simples: nunca carregar mais do que cabe numa mala.",
  "Essa regra deixou a vida mais leve e mais barata.",
  "Ela também troca trabalho por hospedagem em vários países.",
  "Assim conhece pessoas novas e economiza no aluguel.",
  "O segredo, segundo ela, é ter coragem para começar.",
  "E você, teria coragem de viver assim?",
  "Conta pra gente nos comentários e compartilha com um amigo.",
  "Até o próximo episódio, e boa viagem.",
];

// With wordsFile, the voice also writes when it starts each word ("ms<TAB>word" per line): the truth
// "Palavra por palavra" is measured against. The audio is then 16 kHz, the format in which the voice
// reports those times right (at its default 22 kHz they come out about 1.38 times too late).
async function speak(dir, dest, { lines = SPEECH, wordsFile = null } = {}) {
  const name = path.basename(dest, ".wav");
  const text = path.join(dir, `${name}.txt`), script = path.join(dir, `${name}.ps1`);
  fs.writeFileSync(text, lines.join("\n"), "utf8");
  fs.writeFileSync(script, [
    "param([string]$TextFile, [string]$OutFile, [string]$WordsFile)",
    "Add-Type -AssemblyName System.Speech",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$voice = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'pt-BR' } | Select-Object -First 1",
    "if (-not $voice) { Write-Error 'nenhuma voz pt-BR instalada'; exit 3 }",
    "$s.SelectVoice($voice.VoiceInfo.Name)",
    "$p = New-Object System.Speech.Synthesis.PromptBuilder",
    "foreach ($line in (Get-Content -Encoding UTF8 $TextFile)) { $p.AppendText($line); $p.AppendBreak([TimeSpan]::FromMilliseconds(900)) }",
    "$global:w = New-Object System.Collections.ArrayList",
    "if ($WordsFile) {",
    "  $s.add_SpeakProgress({ param($o, $e) [void]$global:w.Add($e.AudioPosition.TotalMilliseconds.ToString([cultureinfo]::InvariantCulture) + [char]9 + $e.Text) })",
    "  $s.SetOutputToWaveFile($OutFile, (New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)))",
    "} else { $s.SetOutputToWaveFile($OutFile) }",
    "$s.Speak($p)",
    "$s.Dispose()",
    "if ($WordsFile) { [System.IO.File]::WriteAllLines($WordsFile, [string[]]$global:w, (New-Object System.Text.UTF8Encoding($false))) }",
  ].join("\r\n"), "utf8");
  await run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-TextFile", text, "-OutFile", dest, ...(wordsFile ? ["-WordsFile", wordsFile] : [])]);
}

// name → { needs: [source keys], build(dest, src, dir) }. Everything 1280×720 unless noted.
const FIXTURES = {
  // 90 s of the news bulletin's presenter talking (one face, real speech with pauses): local search
  // by audio energy and Whisper.
  fala: { file: "fala.mp4", needs: ["noticiario"], build: (dest, src) => join(dest, [[src.noticiario, 60, 90]]) },
  // Windows' voice reading SPEECH over a close-up from the interview: a transcript we know, for the AI flows.
  "fala-ia": {
    file: "fala-ia.mp4", needs: ["podcast"],
    build: async (dest, src, dir) => {
      const wav = path.join(dir, "fala.wav");
      await speak(dir, wav);
      await ffmpeg(["-ss", "380", "-i", src.podcast, "-i", wav, "-map", "0:v", "-map", "1:a", "-vf", "scale=1280:720,fps=30", "-shortest", ...ENC, dest]);
    },
  },
  // The same voice and close-up, six lines (about 32 s), with the time each word starts in palavras.tsv
  // beside the video: the truth "Palavra por palavra" is checked against.
  palavras: {
    file: "palavras.mp4", needs: ["podcast"],
    build: async (dest, src, dir) => {
      const wav = path.join(dir, "palavras.wav");
      await speak(dir, wav, { lines: SPEECH.slice(0, 6), wordsFile: dest.replace(/\.mp4$/, ".tsv") });
      await ffmpeg(["-ss", "380", "-i", src.podcast, "-i", wav, "-map", "0:v", "-map", "1:a", "-vf", "scale=1280:720,fps=30", "-shortest", ...ENC, dest]);
    },
  },
  // Interview: four 6 s close-ups from two different shots, cropped left and right so the face sits
  // at ~0.67 / ~0.33 by turns, then 10 s of the wide shot with three people. Camera cuts at 6, 12, 18 and 24 s.
  rosto: {
    file: "rosto.mp4", needs: ["podcast"], cutAt: 6,
    build: (dest, src) => join(dest, [[src.podcast, 270, 6, "left"], [src.podcast, 215, 6, "right"], [src.podcast, 300, 6, "left"], [src.podcast, 225, 6, "right"], [src.podcast, 120, 10]]),
  },
  // Synthetic: a test pattern and a tone that rises steadily (300 Hz + 20 Hz per second), so the pitch
  // of an exported clip tells which moment of the source it plays ("Gancho no início").
  tom: {
    file: "tom.mp4", needs: [],
    build: (dest) => ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=60", "-f", "lavfi", "-i", "aevalsrc=0.3*sin(2*PI*(300*t+10*t*t)):s=48000:d=60", "-shortest", ...ENC, dest]),
  },
  // Synthetic: a test pattern and a quiet tone, ten times louder from 41 to 43 s: the liveliest moment
  // the "Gancho" without AI must find.
  energia: {
    file: "energia.mp4", needs: [],
    build: (dest) => ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=60", "-f", "lavfi", "-i", "aevalsrc=0.03*sin(2*PI*440*t)*(1+9*between(t\\,41\\,43)):s=48000:d=60", "-shortest", ...ENC, dest]),
  },
  // Synthetic: a test pattern and a tone, no face anywhere.
  "sem-rosto": {
    file: "sem-rosto.mp4", needs: [],
    build: (dest) => ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=15", "-f", "lavfi", "-i", "sine=frequency=440:duration=15", "-shortest", ...ENC, dest]),
  },
  // The bulletin's first 200 s, copied without re-encoding (1080p, one presenter): a 3-minute clip to scan.
  longo: { file: "longo.mp4", needs: ["noticiario"], build: (dest, src) => ffmpeg(["-ss", "0", "-t", "200", "-i", src.noticiario, "-c", "copy", dest]) },
  // Interview: 9.8 s of the two-shot (two people side by side), then 13.9 s of the wide shot with three.
  duas: { file: "duas.mp4", needs: ["podcast"], build: (dest, src) => join(dest, [[src.podcast, 20, 9.8], [src.podcast, 120, 13.9]]) },
  // Interview, 32.5 s of the wide shot (three people; the two hosts sit close together on the left, the
  // guest on the right): a host asks about grandchildren until 11.1 s, then the guest answers (checked by
  // hand against the transcript and the mouths, see ticket 11).
  "fala-aberta": { file: "fala-aberta.mp4", needs: ["podcast"], build: (dest, src) => join(dest, [[src.podcast, 1474.6, 32.5]]) },
  // Another recording of the same show: 16 s of a single close-up.
  "um-rosto": { file: "um-rosto.mp4", needs: ["umaPessoa"], build: (dest, src) => join(dest, [[src.umaPessoa, 20, 16]]) },
};

// Builds fixtures on demand, once per run. get(name) resolves { file, cutAt } or { skip: reason }.
function fixtures({ dir, sourceDir }) {
  fs.mkdirSync(dir, { recursive: true });
  const made = new Map();
  const get = (name) => {
    if (!made.has(name)) made.set(name, (async () => {
      if (name === "whisper") {
        // Transcription needs FFmpeg's whisper filter, which some builds leave out (yt-dlp's winget FFmpeg does).
        const filters = spawnSync("ffmpeg", ["-hide_banner", "-filters"], { windowsHide: true }).stdout?.toString() ?? "";
        if (!require("../../src/media").hasWhisperFilter(filters)) return { skip: `o FFmpeg do PATH não tem o filtro whisper (instale um build com ele, por exemplo winget install Gyan.FFmpeg, e deixe-o primeiro no PATH)` };
        return fs.existsSync(WHISPER_BASE) ? { file: WHISPER_BASE } : { skip: `o modelo do Whisper "base" não está em models/ (abra a Lasca e transcreva uma vez para baixá-lo)` };
      }
      const f = FIXTURES[name];
      const src = {};
      for (const key of f.needs) {
        src[key] = path.join(sourceDir, SOURCES[key]);
        if (!fs.existsSync(src[key])) return { skip: `vídeo de teste não encontrado: ${src[key]}` };
      }
      const dest = path.join(dir, f.file);
      const t0 = Date.now();
      await f.build(dest, src, dir);
      return { file: dest, cutAt: f.cutAt, seconds: (Date.now() - t0) / 1000 };
    })());
    return made.get(name);
  };
  return { get };
}

module.exports = { fixtures, SOURCES, FIXTURES };
