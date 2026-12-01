# Lasca

Desktop app (Electron, Windows) that turns long videos — mainly podcasts — into short vertical clips. Everything runs locally; the only thing that may leave the machine is transcript text sent to the Anthropic API, and only with the user's own key.

## Where things are

The details of each feature are in its ticket's `## Comments`. The tickets live in the author's private repository, not in this public copy.

- `main.js` — Electron main process: window, all IPC handlers, export loop, `.txt` post files.
- `preload.js` — the only bridge to the page (`window.lasca`).
- `src/media.js` — FFmpeg/FFprobe: tool check (`whisper` filter included), probe, loudness and scene analysis, clip and hook rendering (every clip's sound measured and brought to -14 LUFS, `LOUDNESS`), subtitles.
- `src/faces.js` — local face detection (ONNX in `models/`, cached in `cache/`) and the "Seguir o rosto" / "Duas pessoas" crop paths.
- `src/speakers.js` — "Quem fala": active speaker detection (Light-ASD, ONNX) and its crop path.
- `src/whisper.js` — local transcription through FFmpeg's `whisper` filter, cached in `cache/`; `transcribeLink` is "Só transcrever" (sound in `cache/`, deleted after; transcript cached by link); `saveTranscript`/`saveBeside` write the Baixar tab's transcript files.
- `src/words.js` — where speech is in each transcript cue (`cue.speech`), for word timing.
- `src/ai.js` — Anthropic API: key storage (`safeStorage`), key test, clip picking with structured output.
- `src/downloader.js` — yt-dlp downloads; `cleanError` translates yt-dlp's errors (real messages kept in `scripts/unit-check.js`) and suggests updating the Baixador on an old one's errors. The installed app runs its copy in `Lasca\Dados\ferramentas`, which "Atualizar o baixador" (`updateYtDlp`, `yt-dlp -U`) updates; from the code it is winget's and the button is hidden.
- `src/jobs.js` — the slot each long job runs in (a new one cancels the one before) and `canceled()`, the only cancel error; the page tells it apart with `isCanceled` (`renderer/app.js`). The repo's lint enforces both.
- `src/paths.js` — where data, cache, models and tools are: the repository's `data/`, `cache/`, `models/` and the tools on `PATH` when run from the code; `<drive>\Lasca\Dados` and `resources\ferramentas` in the installed app. Every module takes its folders from here.
- `src/settings.js` — preferences in `settings.json` (`data/` from the code).
- `src/projects.js` — one saved project per video in `projetos/` (`data/` from the code).
- `renderer/` — the UI (`index.html`, `app.js`, `styles.css`), plain JS, no bundler. `shared.js` (`LascaShared`) holds the math both the preview and the export use: crop paths, captions, word timing, hooks, where a clip may end (`cueEnds`, `naturalEnd`), and how the export records a clip (`exportPieces`: one pass or pieces, with their fades). `clip.js` (`LascaClip.edit`) is the only place a clip's video-affecting fields change. A new clip field: its default in `LascaClip.create`; in `jobClip` (`export.js`) if it changes the video; in `UNSAVED` (`project.js`) if it isn't saved. `export.js` (`LascaExport`) builds what "Exportar" sends (`job`) and a clip's `look`, everything its exported video shows: a changed look is a stale export. `captions.js` (`LascaCaptions`) holds the transcript and caption-correction rules: which corrections belong to which transcription, what a new transcription or a reopened project keeps, what the export burns in and the "Palavra por palavra" warning. `project.js` (`LascaProject`) is what the saved project holds: `data` (what is written), `restore` (the clips, ids, selection and analysis that come back) and `notice` (the message when the video opens); `app.js` decides when to write. `moments.js` (`LascaMoments`) is the local search: `pick` chooses the clips "Encontrar momentos" finds without AI, from the speech and the audio's energy, with rank and reason; `hook` suggests a local clip's hook by the same rules, among `LascaShared.hookOptions`; `plan` turns the local search, or the AI's answer or error, into the clips and message of "Encontrar momentos" (the click in `app.js` only fetches and draws).
- `scripts/` — the checks below; shared code in `scripts/lib/`. `scripts/build-installer.js` builds the installer.

## Checks

- `npm run check` — unit checks plus the media pipeline smoke test. No window, no network, no cost. Run it before every commit. The `pre-commit` hook in `scripts/hooks/` runs the unit checks and the repo's own lint on every commit; enable it once per clone with `git config core.hooksPath scripts/hooks`.
- `npm run check:app` — opens the app in test windows and runs every UI/AI flow unattended, then prints passed/failed/skipped per flow and exits 1 on any failure (about 10 min; no new line in `cache/check-app-ultimo.log` for several minutes means it is stuck). Run it before committing anything that touches the UI, framing, AI or settings. `npm run check:app -- rosto duas` runs only those flows; `--keep` keeps the test folder (videos, screenshots, exports); `--download <url>` adds the network download flow, which otherwise never runs.
  - Flows are modules `scripts/*-check.js` (`{ name, title, fixtures, run(t) }`); `scripts/check-app.js` gives each one `t.launch()` (a window with its own preferences, cache and Chromium profile), `t.open()`, `t.fixture()`, `t.file()`, `t.mock`, `t.note()`, `t.noErrors()`. A new UI flow goes in the `FLOWS` list there.
  - All connections go through `scripts/lib/devtools.js` (port 9334: waits for the port to be free, retries, closes the app for sure). A Lasca you drive for the user and leave open uses `HAND_PORT` (9335), never 9334: `check:app` stops at once if 9334 is taken, and the agent can't close the user's window.
  - Test videos are cut by `scripts/lib/fixtures.js` from the user's real videos in `<app drive>\Lasca\Baixados` (read only; `LASCA_TEST_VIDEOS` points elsewhere), plus synthetic ones and Windows' pt-BR voice. A missing source video marks the flows that need it as skipped, and so does a missing Whisper model or an FFmpeg built without the `whisper` filter (`LASCA_FFMPEG_FILTERS` simulates the filter list).
  - The run lives in `cache/check-app-<time>/` and is deleted at the end; the app is pointed there by `LASCA_DATA_DIR`, `LASCA_CACHE_DIR`, `LASCA_USER_DATA` and `TEMP`. The user's `data/settings.json` is backed up, never used by the test windows, and checked at the end. The AI only talks to `scripts/mock-anthropic.js`.
- `npm run instalador` — builds `dist\Lasca-Instalador-<version>.exe` (electron-builder, NSIS, per user) with the pinned FFmpeg and the yt-dlp from this PC's winget packages; stops if FFmpeg isn't the pinned build with `whisper`. Raise `version` in `package.json` for each new installer.
- `npm run check:instalador` — only when asked (several minutes): builds, installs silently into `cache/instalador-teste-<time>` mapped to a free drive letter (`subst`), opens the installed app, uninstalls. Refuses to run where a real Lasca is installed.

## Environment traps (the user's Windows PCs)

- The work moves between two PCs that differ: which drive has room, `npm` vs `npm.cmd`, which test videos exist, which FFmpeg is on `PATH`.
- FFmpeg is pinned to winget `yt-dlp.FFmpeg` version `N-121583-g4348bde2d2-20251031`, the last build checked to have the `whisper` filter (the 2026 builds lack it). Install it with `winget install --id yt-dlp.FFmpeg --exact --version <that> --force`; confirm with `ffmpeg -h filter=whisper` after any FFmpeg change. Outputs go to `<app drive>\Lasca` (`OUTPUT_ROOT` in `src/paths.js`); check free space before writing large files to another drive.
- The shell runs inside the Claude desktop app (MSIX). Writes to `AppData` and `AppData\Local\Temp` from this shell land in the app's private storage: other programs, and the Read tool, may not see them. Keep app data and test artifacts in the app folder; never install global npm packages from here.
- Git Bash eats backslashes and GNU `sed` reads `\L`, `\U` in a replacement as case changes: write paths with `/` in `node -e`, and change text with accents or backslashes with the Edit tool. A script with quotes or backticks goes in a file (`cat > x.js <<'EOF'`), not in `node -e '…'`. Python may be missing; script in Node.
- Windows PowerShell 5.1: write `${var}:` before a colon; native commands don't receive here-strings on stdin (write a file and pass its path, e.g. `git commit -F file`); `Set-Content -Encoding utf8` adds a BOM; read UTF-8 files with `Get-Content -Encoding utf8`; after a `winget` install, reload `PATH` from the registry before calling the new tool.
- npm 11 skips install scripts: after `npm install`, check that `node_modules/electron/dist/electron.exe` exists (the `postinstall` script downloads it).

## Workflow

- One ticket per conversation: start from the ticket file, finish by updating its status and `## Comments`, review the diff with `mattpocock-skills:code-review` (Standards: `CODING_STANDARDS.md`; Spec: the ticket file), then one commit per ticket.
- Before touching AI code, check current model IDs, prices and request shapes with the `claude-api` skill.
- After each ticket's commit, `git push` to `origin` (private GitHub repo), so the work can be continued from another computer. Run `git pull` before starting a ticket.

## Agent skills

### Issue tracker

Issues live as local markdown files under `.scratch/<feature-slug>/issues/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`, recorded as a `Status:` line in each issue file. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
