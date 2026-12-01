const api = window.lasca;
const $ = (id) => document.getElementById(id);

// Export formats and the preview/export math live in shared.js (also required by src/ for the export).
const ASPECT_RATIOS = Object.fromEntries(Object.entries(LascaShared.ASPECTS).map(([k, a]) => [k, a.ratio]));
// Every edit that changes a clip's video goes through clip.js (LascaClip.edit, applied by applyEdit).
const { MIN_CLIP } = LascaClip;

const state = {
  video: null,          // { path, url, name, duration, width, height, hasAudio }
  analysis: null,       // { loudness, cuts }
  clips: [],            // { id, start, end, score, title, focus, enabled, thumb, status, error, output }
  selected: null,
  transcript: null,     // { srtPath, cues: [{ start, end, text }], model, language } from Whisper
  corrections: {},      // { "<model>|<language>": { cueKey: text } }: the user's fixes, per transcription
  settings: { aspect: "9:16", quality: "rapida", captionSource: "none", captionStyle: "curtas", srtFile: null, outputDir: "" },
  playUntil: null,
  playThen: null,       // { start, end, hook } to play once playUntil is reached: the clip after its hook
  playSkips: [],        // the stretches taken out of the clip "Tocar" plays, jumped over
  busy: { analyzing: false, exporting: false },
  whisper: false,       // FFmpeg has the whisper filter: the local search transcribes before it picks
};
let nextId = 1;
// "Tirar trecho" (X) marks a stretch in two presses: the first stores where it starts.
let cutMark = null;   // { id, t }

const video = $("video");

// ---------- Helpers ----------

function fmt(t, withMs = false) {
  t = Math.max(0, t || 0);
  const base = LascaShared.minutes(t);
  return withMs ? `${base}.${Math.floor((t % 1) * 10)}` : base;
}

function bytes(n) {
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

let toastTimer;
// An error from main.js as the user should read it: Electron wraps it in "Error invoking remote method …".
const ipcMessage = (e) => e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
// A cancel the user asked for (src/jobs.js canceled()), told from an error by its text: an error from
// main.js, or the error text of an export result.
const isCanceled = (e) => String(e?.message ?? e ?? "").includes("Cancelado");

function toast(msg, kind = "") {
  const el = $("toast");
  el.textContent = msg;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), kind === "error" ? 8000 : 3500);
}

// A button doing its job (ticket 23): disabled against a second click, but it keeps its colour
// (styles.css, [aria-busy]) and says what it is doing. setBusy(btn, null) puts its label back and
// turns it on; while it is busy, nothing else turns it on (setEnabled waits) or renames it
// (setIdleLabel keeps the new label for when the work ends).
const isBusy = (btn) => btn.hasAttribute("aria-busy");
function setBusy(btn, label) {
  if (label) {
    if (!isBusy(btn)) btn.dataset.idleLabel = btn.textContent;
    btn.textContent = label;
    btn.setAttribute("aria-busy", "true");
  } else if (isBusy(btn)) {
    btn.textContent = btn.dataset.idleLabel;
    btn.removeAttribute("aria-busy");
    delete btn.dataset.idleLabel;
  }
  btn.disabled = Boolean(label);
}
function setEnabled(btn, on) {
  if (!isBusy(btn)) btn.disabled = !on;
}
function setIdleLabel(btn, label) {
  if (isBusy(btn)) btn.dataset.idleLabel = label;
  else btn.textContent = label;
}

function setProgress(el, p, label) {
  el.hidden = false;
  el.querySelector("i").style.width = `${Math.round(p * 100)}%`;
  el.querySelector("span").textContent = label;
}

function selectedClip() {
  return state.clips.find((c) => c.id === state.selected) ?? null;
}

// A colour token from styles.css (:root), for what the page draws on canvases.
const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// ---------- Loading ----------

async function openVideo(file) {
  if (!file) return;
  try {
    const info = await api.loadVideo(file);
    if (!info.width) throw new Error("Esse arquivo não tem uma faixa de vídeo.");
    // A missing project only means a clean start; it never stops the video from opening.
    const saved = await api.loadProject(info.path).catch(() => ({ status: "new" }));
    flushProject();
    api.cancelFaces();
    state.video = info;
    state.analysis = null;
    state.clips = [];
    state.selected = null;
    state.transcript = null;
    state.corrections = {};
    if (state.settings.captionSource === "auto") state.settings.captionSource = "none";
    const restored = saved.status === "restored";
    if (restored) restoreProject(saved.project);
    // Only a change made from here on is written; a replaced or unreadable project is written over at once.
    lastProject = saved.status === "new" || restored ? projectJson() : null;
    if (!lastProject) scheduleProject();
    updateCaptionSource();
    $("transcribe-status").textContent = state.transcript
      ? `Legendas prontas: ${state.transcript.cues.length} fala${state.transcript.cues.length === 1 ? "" : "s"} (salvas no projeto)${correctionsNote()}. Elas entram em todos os cortes exportados.`
      : "Roda no seu computador com Whisper. O modelo é baixado uma vez.";
    setEnabled($("btn-transcribe"), info.hasAudio);
    video.src = info.url;
    setTab("editor");
    $("video-meta").innerHTML =
      `<b></b> · ${info.width}×${info.height} · ${fmt(info.duration)} · ${bytes(info.size)}${info.hasAudio ? "" : " · sem áudio"}`;
    $("video-meta").querySelector("b").textContent = info.name;
    setEnabled($("btn-analyze"), info.hasAudio);
    if (!info.hasAudio) toast("Esse vídeo não tem áudio, então a busca automática fica indisponível. Marque cortes manuais.", "error");
    else {
      const notice = LascaProject.notice(saved.status, state);
      if (notice) toast(notice.text, notice.kind);
    }
    renderAll();
    if (state.selected) seek(selectedClip().start);
    loadThumbs();
    requestAnimationFrame(layoutCrop);
  } catch (e) {
    toast(`Não consegui abrir o vídeo: ${e.message}`, "error");
  }
}

// ---------- Project (saved per video) ----------

// What is saved and what comes back are LascaProject's (project.js); the page decides when to write.
let lastProject = null; // JSON of what was last written (or restored) for the open video
let projectTimer = null;

const projectJson = () => JSON.stringify(LascaProject.data(state));

// Puts a saved project back into the page, over the clean state openVideo just set.
function restoreProject(p) {
  const back = LascaProject.restore(p, nextId);
  Object.assign(state, { clips: back.clips, selected: back.selected, analysis: back.analysis });
  nextId = back.nextId;
  if (back.transcript) state.transcript = back.transcript;
  Object.assign(state.corrections, back.corrections);
  if (back.caption?.source === "file") state.settings.srtFile = back.caption.srtFile;
  if (back.caption) state.settings.captionSource = back.caption.source;
}

// Called after any change; writes half a second after the last one, and only if something changed.
function scheduleProject() {
  if (!state.video) return;
  markStaleExports();
  clearTimeout(projectTimer);
  projectTimer = setTimeout(flushProject, 500);
}
function flushProject(sync = false) {
  clearTimeout(projectTimer);
  projectTimer = null;
  if (!state.video) return;
  const json = projectJson();
  if (json === lastProject) return;
  lastProject = json;
  const file = state.video.path, data = JSON.parse(json);
  if (sync) api.saveProjectNow(file, data);
  else api.saveProject(file, data).catch(() => { lastProject = null; /* tried again on the next change */ });
}
// Closing the window right after a change still saves it.
window.addEventListener("beforeunload", () => flushProject(true));

$("btn-pick").onclick = async () => openVideo(await api.pickVideo());
$("btn-open").onclick = async () => {
  if (state.busy.exporting) return toast("Espere a exportação terminar.");
  openVideo(await api.pickVideo());
};

const drop = $("drop");
["dragenter", "dragover"].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); if (ev === "drop" || !e.relatedTarget) drop.classList.remove("over"); }));
document.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (state.tab === "downloads") addLocalFile(api.pathForFile(file));
  else if (!state.busy.exporting) openVideo(api.pathForFile(file));
});

// ---------- Analysis ----------

$("btn-analyze").onclick = async () => {
  if (!state.video || state.busy.analyzing) return;
  state.busy.analyzing = true;
  setBusy($("btn-analyze"), "Encontrando momentos…");
  $("btn-cancel-analyze").hidden = false;
  setProgress($("analyze-progress"), 0, "Começando…");
  const options = {
    minLength: Number($("opt-min").value),
    maxLength: Number($("opt-max").value),
    count: Number($("opt-count").value),
    useScenes: $("opt-scenes").checked,
  };
  const source = state.video.path;
  try {
    // Without a key the local search reads the speech, so it transcribes first (cached), as the AI does.
    // If that fails, the sound alone still finds clips.
    let note = "";
    if (!state.ai.hasKey && !state.transcript && state.whisper) {
      setProgress($("analyze-progress"), 0, "Transcrevendo para ler a fala…");
      try {
        if (!(await transcribeVideo())) return;
      } catch (e) {
        if (isCanceled(e)) throw e;
        note = ` A transcrição falhou, então só o som contou: ${ipcMessage(e)}`;
      }
    }
    // The local pass always runs: it draws the energy timeline and is the fallback if the AI fails.
    const res = await api.analyze({ file: source, duration: state.video.duration, options });
    if (state.video?.path !== source) return;
    state.analysis = { loudness: res.loudness, cuts: res.cuts };
    let ai, aiError;
    if (state.ai.hasKey) {
      try {
        if (!state.transcript) {
          setProgress($("analyze-progress"), 1, "Transcrevendo antes de chamar a IA…");
          if (!(await transcribeVideo())) return;
        }
        setProgress($("analyze-progress"), 1, `${state.ai.model ?? "IA"} escolhendo os melhores trechos…`);
        ai = await api.aiPickClips({ cues: spokenCues(), duration: state.video.duration, ...options });
        if (state.video?.path !== source) return;
      } catch (e) {
        if (isCanceled(e)) throw e;
        aiError = ipcMessage(e).replace(/^\[\w+\] /, "");
      }
    }
    // What to create and say (LascaMoments.plan). A transcript made for the AI is read by the local search too.
    const { clips: planned, message, kind } = LascaMoments.plan({
      loudness: res.loudness, cuts: res.cuts, cues: spokenCues(), language: state.transcript?.language, options, duration: state.video.duration, note, ai, aiError,
    });
    const picked = planned.map(({ start, end, ...extra }) => newClip(start, end, extra));
    suggestHooks(picked);
    state.clips = LascaClip.afterSearch(state.clips, picked);
    state.selected = state.clips[0]?.id ?? null;
    $("analyze-progress").hidden = true;
    toast(message, kind);
    renderAll();
    loadThumbs();
    if (state.selected) seek(selectedClip().start);
  } catch (e) {
    $("analyze-progress").hidden = true;
    if (isCanceled(e)) toast("Busca cancelada.");
    else toast(`A busca falhou: ${e.message}`, "error");
  } finally {
    $("analyze-progress").hidden = true;
    state.busy.analyzing = false;
    setBusy($("btn-analyze"), null);
    setEnabled($("btn-analyze"), state.video?.hasAudio); // another video, with no sound, may be open by now
    $("btn-cancel-analyze").hidden = true;
  }
};
$("btn-cancel-analyze").onclick = () => { api.cancelAnalysis(); api.cancelTranscribe(); api.cancelAiPick(); };

api.onAnalyzeProgress((p) => setProgress($("analyze-progress"), p.progress, `${p.stage} · ${Math.round(p.progress * 100)}%`));

// The minimum can never pass the maximum: moving one drags the other along.
function syncRange(changed) {
  const min = $("opt-min"), max = $("opt-max");
  if (Number(min.value) <= Number(max.value)) return;
  const fix = changed === min ? max : min;
  const options = [...fix.options].map((o) => Number(o.value));
  const target = Number(changed.value);
  fix.value = changed === min
    ? options.find((v) => v >= target) ?? options[options.length - 1]
    : [...options].reverse().find((v) => v <= target) ?? options[0];
  toast(changed === min ? "O máximo subiu para acompanhar o mínimo." : "O mínimo desceu para acompanhar o máximo.");
}
$("opt-min").onchange = (e) => syncRange(e.target);
$("opt-max").onchange = (e) => syncRange(e.target);

const newClip = (start, end, extra = {}) => LascaClip.create(nextId++, start, end, extra);

// Applies an edit (LascaClip.edit) to the clip in place, since the page holds references to it: the
// card's note, the warning, the saved project (only when the clip changed). The caller redraws; the
// result says what went stale.
const clipContext = () => ({ cues: spokenCues(), maxLength: Number($("opt-max").value), duration: state.video?.duration });
function applyEdit(c, intent) {
  const result = LascaClip.edit(c, intent, clipContext());
  const changed = Object.keys(result.clip).some((k) => result.clip[k] !== c[k]);
  Object.assign(c, result.clip);
  if (result.note === null) hookNotes.delete(c.id);
  else if (result.note !== undefined) hookNotes.set(c.id, result.note);
  if (result.toast) toast(result.toast);
  if (changed) scheduleProject();
  return result;
}

// What "Copiar descrição" puts on the clipboard: the post text, a blank line, then the hashtags.
function postText(c) {
  return [c.description?.trim(), c.hashtags?.trim()].filter(Boolean).join("\n\n");
}

async function loadThumbs() {
  for (const c of state.clips) {
    if (c.thumb) continue;
    try {
      c.thumb = await api.thumbnail(state.video.path, c.start + Math.min(2, (c.end - c.start) / 2));
      const el = document.querySelector(`.clip[data-id="${c.id}"] .thumb`);
      if (el) el.style.backgroundImage = `url(${c.thumb})`;
    } catch { /* thumbnail is cosmetic */ }
  }
}

// ---------- Player ----------

function seek(t) {
  video.currentTime = Math.max(0, Math.min(state.video?.duration ?? 0, t));
}

function togglePlay() {
  if (!state.video) return;
  state.playUntil = null;
  state.playThen = null;
  video.paused ? video.play() : video.pause();
}

// With the hook on, "Tocar" plays it as the export does: the hook, then the clip from its start,
// jumping over the stretches taken out of it.
function playClip(clip) {
  const hook = activeHook(clip);
  seek(hook ? hook.start : clip.start);
  state.playUntil = hook ? hook.end : clip.end;
  state.playThen = hook ? { start: clip.start, end: clip.end, hook } : null;
  state.playSkips = LascaShared.removedOf(clip);
  video.play();
}
// Called on every frame while playing (follow) and on timeupdate: ends the hook or the clip on time,
// and while the clip itself plays, jumps over a stretch taken out of it.
function checkPlayEnd() {
  if (state.playUntil === null) return;
  const skip = !state.playThen && state.playSkips?.find((r) => video.currentTime >= r.start && video.currentTime < r.end - 0.05);
  if (skip) return seek(skip.end);
  if (video.currentTime < state.playUntil) return;
  if (state.playThen) {
    seek(state.playThen.start);
    state.playUntil = state.playThen.end;
    state.playThen = null;
  } else {
    video.pause();
    state.playUntil = null;
  }
}

$("btn-play").onclick = togglePlay;
video.addEventListener("play", () => ($("btn-play").textContent = "❚❚"));
video.addEventListener("pause", () => ($("btn-play").textContent = "▶"));
video.addEventListener("loadedmetadata", layoutCrop);
video.addEventListener("timeupdate", () => {
  checkPlayEnd();
  updatePlayhead();
});

function updatePlayhead() {
  const d = state.video?.duration || 1;
  $("playhead").style.left = `${(video.currentTime / d) * 100}%`;
  $("time").textContent = `${fmt(video.currentTime, true)} / ${fmt(d)}`;
}

// Shows the crop rectangle of the chosen format over the displayed video.
function layoutCrop() {
  updateTalkHead();
  const crop = $("crop");
  if (!state.video || !video.videoWidth) { crop.hidden = true; $("pair-preview").hidden = true; $("caption-preview").hidden = true; $("vertical-preview").hidden = true; $("player").classList.remove("pair"); return; }
  // "Duas pessoas" shows the stacked montage itself instead of a frame over the source.
  const pair = selectedClip()?.framing === "duas";
  $("player").classList.toggle("pair", pair);
  if (pair) { crop.hidden = true; $("caption-preview").hidden = true; $("vertical-preview").hidden = true; drawPair(); return; }
  $("pair-preview").hidden = true;
  sizeVertical();
  const box = $("player").getBoundingClientRect();
  const vr = video.videoWidth / video.videoHeight;
  let w = box.width, h = box.width / vr;
  if (h > box.height) { h = box.height; w = h * vr; }
  Object.assign(crop.style, { left: `${(box.width - w) / 2}px`, top: `${(box.height - h) / 2}px`, width: `${w}px`, height: `${h}px` });

  const ratio = ASPECT_RATIOS[state.settings.aspect];
  const cw = Math.min(w, h * ratio), ch = Math.min(h, w / ratio);
  const focus = clipFocus(selectedClip(), video.currentTime);
  const frame = $("crop-frame");
  const left = (w - cw) * focus, top = (h - ch) / 2;
  Object.assign(frame.style, { left: `${left}px`, width: `${cw}px`, top: `${top}px`, height: `${ch}px` });
  // Dim what will be cut away (a gradient, since box-shadow masks don't paint over the video layer).
  const dim = "rgba(0,0,0,.6)";
  crop.style.background = cw < w
    ? `linear-gradient(to right, ${dim} ${left}px, transparent ${left}px ${left + cw}px, ${dim} ${left + cw}px)`
    : `linear-gradient(to bottom, ${dim} ${top}px, transparent ${top}px ${top + ch}px, ${dim} ${top + ch}px)`;
  $("crop-label").textContent = state.settings.aspect;
  crop.hidden = Math.abs(cw - w) < 1 && Math.abs(ch - h) < 1;
  layoutCaption((box.width - w) / 2 + left, (box.height - h) / 2 + top, cw, ch);
  const k = video.videoWidth / w;
  verticalSource = crop.hidden ? null : { x: left * k, y: top * k, w: cw * k, h: ch * k };
  drawVertical();
}

// Beside the source, the selected clip as it will be exported: the crop of the current frame and its
// caption (the "Duas pessoas" montage already takes the player's place).
let verticalSource = null;
function sizeVertical() {
  const canvas = $("vertical-preview");
  const show = state.settings.aspect !== "16:9" || video.videoWidth / video.videoHeight < 16 / 9 - 0.01;
  canvas.hidden = !show;
  if (show) canvas.style.width = `${$("player").getBoundingClientRect().height * ASPECT_RATIOS[state.settings.aspect]}px`;
}
function drawVertical() {
  const canvas = $("vertical-preview");
  if (canvas.hidden) return;
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  if (!r.width) return;
  if (canvas.width !== Math.round(r.width * dpr) || canvas.height !== Math.round(r.height * dpr)) {
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const s = verticalSource ?? { x: 0, y: 0, w: video.videoWidth, h: video.videoHeight };
  if (video.readyState >= 2) {
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(video, s.x, s.y, s.w, s.h, 0, 0, canvas.width, canvas.height);
  }
  const caption = $("caption-preview");
  if (!caption.hidden && caption.width) ctx.drawImage(caption, 0, 0, canvas.width, canvas.height);
}
new ResizeObserver(() => { layoutCrop(); drawWave(); }).observe(document.body);

// The followed crop moves while the video plays; timeupdate is too coarse for that. One loop at a
// time: a quick pause/play must not leave two loops repainting every frame.
let followFrame = 0;
function follow() {
  followFrame = 0;
  if (video.paused) return;
  checkPlayEnd();
  // The caption changes word by word too.
  if (usesFaces(selectedClip()) || state.settings.captionSource !== "none") layoutCrop();
  else drawVertical();
  followFrame = requestAnimationFrame(follow);
}
video.addEventListener("play", () => {
  cancelAnimationFrame(followFrame);
  follow();
});
video.addEventListener("seeked", layoutCrop);
video.addEventListener("loadeddata", layoutCrop);

// ---------- Follow the face ----------

// Crop position of a clip at a video time. "Seguir o rosto" reads the detected track (centre until it
// is ready, or when detection failed, as the export does); "Manual" is the slider. focusAt() is the
// same function the export turns into the FFmpeg crop (renderer/shared.js).
function clipFocus(c, time) {
  if (!c) return 0.5;
  if (c.framing !== "rosto" && c.framing !== "fala") return c.focus;
  if (!c.track || c.trackKey !== trackKey(c)) return 0.5;
  return LascaShared.focusAt(c.track, Math.min(c.end, Math.max(c.start, time)) - c.start);
}

// A track belongs to one mode, one range and one format (and in "Quem fala", one set of corrections);
// changing any needs a new one (detections and speaker scores are cached, so that is quick). In "duas",
// c.track is a pairTrack() result; in "fala", a speakerTrack() result.
const trackKey = (c) => `${c.framing}|${c.start.toFixed(3)}|${c.end.toFixed(3)}|${state.settings.aspect}` +
  (c.framing === "fala" ? `|${JSON.stringify(c.speakers ?? [])}` : "");
const usesFaces = (c) => c?.framing === "rosto" || c?.framing === "duas" || c?.framing === "fala";
const pairOf = (c) => (c?.framing === "duas" && c.track && c.trackKey === trackKey(c) ? c.track : null);

let facesRunning = false;
// Detects faces for every "Seguir o rosto" or "Duas pessoas" clip whose track is missing or stale, one at a time.
async function queueFaces() {
  if (facesRunning || !state.video) return;
  facesRunning = true;
  const source = state.video.path;
  try {
    let c;
    while (state.video?.path === source &&
      (c = state.clips.find((x) => usesFaces(x) && x.trackKey !== trackKey(x) && !x.faces?.error))) {
      const key = trackKey(c);
      c.faces = { busy: true, progress: 0 };
      renderFaceNote(c);
      try {
        const track = await api.faceTrack({ file: source, clip: { id: c.id, start: c.start, end: c.end, speakers: c.speakers ?? [] }, aspect: state.settings.aspect, mode: c.framing });
        if (state.video?.path !== source) return;
        // The clip may have been edited meanwhile; then the loop runs again for the new range.
        if (trackKey(c) === key) { c.track = track; c.trackKey = key; }
        c.faces = { done: true };
      } catch (e) {
        if (isCanceled(e)) return;
        c.faces = { error: ipcMessage(e) };
      }
      renderFaceNote(c);
      if (c.id === state.selected) layoutCrop();
    }
  } finally {
    facesRunning = false;
    renderFacesProgress();
  }
}

// Overall line under the clip list: which clip is being scanned and how far.
function renderFacesProgress() {
  const el = $("faces-progress");
  const pending = state.clips.filter((c) => usesFaces(c) && c.trackKey !== trackKey(c) && !c.faces?.error);
  const busy = state.clips.find((c) => c.faces?.busy);
  if (!busy || !pending.length) { el.hidden = true; return; }
  const n = state.clips.indexOf(busy) + 1;
  setProgress(el, busy.faces.progress, `Procurando rostos no corte ${n} · ${Math.round(busy.faces.progress * 100)}% · faltam ${pending.length}`);
}

api.onFacesProgress((p) => {
  const c = state.clips.find((x) => x.id === p.id);
  if (!c?.faces?.busy) return;
  c.faces.progress = p.progress;
  renderFaceNote(c);
});

// What the card says about the framing: progress, the no-face warning, or how many shots were followed.
function faceNote(c) {
  if (!usesFaces(c)) return { text: "", kind: "" };
  const talk = c.framing === "fala";
  if (c.faces?.busy) return { text: `${talk ? "Vendo quem fala" : "Procurando rostos"}… ${Math.round(c.faces.progress * 100)}%`, kind: "" };
  if (c.faces?.error) return { text: `A detecção de rosto falhou: ${c.faces.error} O corte fica no centro.`, kind: "warn" };
  if (!c.track || c.trackKey !== trackKey(c)) return { text: talk ? "Aguardando a análise de quem fala…" : "Aguardando a detecção de rosto…", kind: "" };
  if (c.framing === "duas") return pairNote(c.track);
  // With no room to move sideways no face is looked for: that isn't a clip without faces (ticket 42).
  if (c.track.fullWidth) return { text: "Este formato usa toda a largura do vídeo: não há recorte para mover.", kind: "ok" };
  if (talk) return talkNote(c);
  const shots = c.track.shots;
  const without = shots.filter((s) => !s.face).length;
  if (!c.track.hasFace) return { text: "Nenhum rosto encontrado: o corte fica no centro. Use \"Manual\" para escolher o enquadramento.", kind: "warn" };
  if (without) return { text: `Sem rosto em ${without} de ${shots.length} planos: ali o corte fica no centro.`, kind: "warn" };
  return { text: shots.length > 1 ? `Seguindo o rosto em ${shots.length} planos.` : "Seguindo o rosto.", kind: "ok" };
}

function renderFaceNote(c) {
  const li = document.querySelector(`.clip[data-id="${c.id}"]`);
  if (li) {
    frameThumb(li, c);
    const { text, kind } = faceNote(c);
    const el = li.querySelector(".face-note");
    el.textContent = text;
    el.className = `face-note ${kind}`;
    el.hidden = !text;
    li.querySelector(".thumb .face-warn").hidden = kind !== "warn";
    li.querySelector(".thumb .face-warn").textContent = c.framing === "duas" ? "sem 2 pessoas" : "sem rosto";
    li.querySelector(".suggest-follow").hidden = !(pairOf(c) && !c.track.hasPair);
    li.querySelector(".swap").hidden = c.framing !== "duas";
    li.querySelector(".swap").classList.toggle("on", !!c.swap);
    renderTalk(li, c);
  }
  renderFacesProgress();
}

// ---------- Who is speaking ----------

// The card note for "Quem fala": how many moves, how many corrections, and what happens with one face.
function talkNote(c) {
  const t = c.track;
  if (!t.hasFace) return { text: "Nenhum rosto encontrado: o corte fica no centro. Use \"Manual\" para escolher o enquadramento.", kind: "warn" };
  if (t.maxPeople < 2) return { text: "Só 1 rosto: o corte segue esse rosto, como em \"Seguir o rosto\".", kind: "ok" };
  const moves = t.shots.reduce((n, s) => n + Math.max(0, s.turns.length - 1), 0);
  const fixed = (c.speakers ?? []).length;
  const single = t.shots.filter((s) => s.people.length < 2).length;
  const parts = [`Quem fala: ${moves === 0 ? "o corte fica em uma pessoa" : `${moves} troca${moves > 1 ? "s" : ""} de pessoa`}.`];
  if (single) parts.push(`Em ${single} de ${t.shots.length} planos há só uma pessoa: ali o corte segue o rosto.`);
  parts.push(fixed ? `${fixed} trecho${fixed > 1 ? "s" : ""} corrigido${fixed > 1 ? "s" : ""} por você.` : "Errou? Clique no trecho na faixa abaixo e escolha o rosto certo.");
  return { text: parts.join(" "), kind: "ok" };
}

// Which turn's chooser is open: { id, shot, turn } (indexes into the clip's track).
let talkOpen = null;
const TALK_PLACES = (n, k) => (k === 0 ? "à esquerda" : k === n - 1 ? "à direita" : "no meio");

// The strip under the framing buttons: one block per turn, coloured by person (numbered left to right in
// its shot), with the playhead; clicking a block opens the chooser for that stretch.
function renderTalk(li, c) {
  const el = li.querySelector(".talk");
  const t = c.framing === "fala" && c.track && c.trackKey === trackKey(c) ? c.track : null;
  el.hidden = !t || !t.hasFace;
  if (el.hidden) { el.innerHTML = ""; return; }
  const dur = c.end - c.start;
  const blocks = [];
  t.shots.forEach((s, si) => s.turns.forEach((tn, ti) => {
    const k = tn.x === null ? -1 : s.people.indexOf(tn.x);
    const who = k < 0 ? "sem rosto" : `Pessoa ${k + 1} (${TALK_PLACES(s.people.length, k)})`;
    const open = talkOpen?.id === c.id && talkOpen.shot === si && talkOpen.turn === ti;
    blocks.push(`<button class="talk-seg p${k}${tn.manual ? " manual" : ""}${open ? " open" : ""}" data-shot="${si}" data-turn="${ti}"
      style="left:${(100 * tn.start) / dur}%;width:${(100 * (tn.end - tn.start)) / dur}%"
      title="${fmt(c.start + tn.start)} – ${fmt(c.start + tn.end)} · ${who}${tn.manual ? " · corrigido por você" : ""}"
      ${s.people.length < 2 ? "disabled" : ""}>${k < 0 ? "" : k + 1}</button>`);
  }));
  let pick = "";
  const shot = talkOpen?.id === c.id ? t.shots[talkOpen.shot] : null;
  const turn = shot?.turns[talkOpen.turn];
  if (turn) {
    const people = shot.people.map((x, k) =>
      `<button class="ghost small talk-who p${k}${x === turn.x ? " on" : ""}" data-x="${x}">Pessoa ${k + 1} · ${TALK_PLACES(shot.people.length, k)}</button>`).join("");
    pick = `<div class="talk-pick"><span>De ${fmt(c.start + turn.start)} a ${fmt(c.start + turn.end)}, quem fala é:</span>${people}` +
      `${turn.manual ? `<button class="link talk-auto">Voltar ao automático</button>` : ""}</div>`;
  } else talkOpen = null;
  el.innerHTML = `<div class="talk-bar">${blocks.join("")}<i class="talk-head"></i></div>${pick}`;
  updateTalkHead();
}

// The playhead on the selected clip's strip.
function updateTalkHead() {
  const c = selectedClip();
  const head = document.querySelector(".clip.sel .talk-head");
  if (!c || !head) return;
  const f = (video.currentTime - c.start) / (c.end - c.start);
  head.hidden = !(f >= 0 && f <= 1);
  head.style.left = `${100 * Math.min(1, Math.max(0, f))}%`;
}

// A correction covers [a, b] (source seconds) with the face centred at x; x null removes corrections there.
function setSpeaker(c, a, b, x) {
  applyEdit(c, { type: "setSpeaker", a, b, x });
  talkOpen = null;
  renderFaceNote(c);
  queueFaces();
}

// ---------- Two people stacked ----------

// The card note for "Duas pessoas". Fewer than two people: say so and offer "Seguir o rosto".
function pairNote(pair) {
  const n = pair.maxPeople;
  if (!pair.hasPair) {
    const found = n === 0 ? "Nenhum rosto encontrado" : "Só 1 rosto encontrado";
    return { text: `${found}: este modo precisa de duas pessoas lado a lado. Use "Seguir o rosto".`, kind: "warn" };
  }
  const without = pair.shots.filter((s) => !s.pair).length;
  if (without) return { text: `Sem duas pessoas em ${without} de ${pair.shots.length} planos: ali vale o enquadramento do plano mais próximo.`, kind: "warn" };
  return { text: n > 2 ? `Duas pessoas: usando os 2 maiores de ${n} rostos.` : "Duas pessoas: uma em cima, outra embaixo.", kind: "ok" };
}

// Source rectangles (in source pixels) of the top and bottom halves at a video time. Same windows as
// pairFilters() in src/media.js: the shot's x/y, an even-sized crop, the left person on top unless swapped.
function pairWindows(c, time) {
  const pair = pairOf(c);
  if (!pair || !video.videoWidth) return null;
  const t = Math.min(c.end, Math.max(c.start, time)) - c.start;
  const shot = pair.shots.find((s, i) => t < s.end || i === pair.shots.length - 1);
  const vw = video.videoWidth, vh = video.videoHeight;
  const w = 2 * Math.trunc((vw * pair.size.w) / 2), h = 2 * Math.trunc((vh * pair.size.h) / 2);
  const rect = (p) => ({ x: Math.min(vw - w, Math.max(0, vw * p.x)), y: Math.min(vh - h, Math.max(0, vh * p.y)), w, h });
  const [top, bottom] = c.swap ? [shot.right, shot.left] : [shot.left, shot.right];
  return { top: rect(top), bottom: rect(bottom) };
}

// The hook "Tocar" is playing at this video time, if any: a seek away leaves it behind.
function playingHook(time) {
  const hook = state.playThen?.hook;
  return hook && time >= hook.start && time < hook.end ? hook : null;
}
// The automatic cues at a video time: inside a playing hook, only what it says, as in the export.
function previewCues(time) {
  const hook = playingHook(time);
  return hook ? LascaShared.cuesInHook(spokenCues(), hook) : spokenCues();
}

// The caption the export shows at a video time: the cues of the chosen source (automatic transcript
// or .srt file), cut into the same bursts as sliceSrt() in src/media.js.
function captionAt(time) {
  const words = captionWordsAt(time);
  if (words !== undefined) return words ? words.words.join(" ") : "";
  const s = state.settings;
  const cues = s.captionSource === "auto" ? previewCues(time)
    : s.captionSource === "file" && fileCues.path === s.srtFile ? fileCues.cues : null;
  const q = cues?.find((x) => time >= x.start && time < x.end);
  if (!q) return "";
  const short = s.captionStyle !== "frases";
  const bursts = LascaShared.captionBursts({ a: q.start, b: q.end, text: q.text }, short ? LascaShared.SHORT_CAPTION_WORDS : 0);
  return (bursts.find((x) => time < x.b) ?? bursts[bursts.length - 1])?.text ?? "";
}

// "Palavra por palavra" when it applies (automatic captions with word timing): the group on screen at
// a video time and the word being said ({ words, on }, or null between groups), as wordSrt() in
// src/media.js exports it. undefined when the style doesn't apply and the captions are "Curtas".
let wordCache = { transcript: null, fixes: null, hook: null, groups: [] };
function captionWordsAt(time) {
  if (!wordsApply()) return undefined;
  const fixes = JSON.stringify(currentCorrections());
  const hook = playingHook(time);
  if (wordCache.transcript !== state.transcript || wordCache.fixes !== fixes || wordCache.hook !== hook) {
    wordCache = { transcript: state.transcript, fixes, hook, groups: LascaShared.wordGroups(previewCues(time)) };
  }
  return LascaShared.wordCaptionAt(wordCache.groups, time);
}
const wordsApply = () => LascaCaptions.words(state.settings, state.transcript);

// Cues of the chosen .srt file, for the "Duas pessoas" preview.
let fileCues = { path: null, cues: [] };
async function loadFileCues() {
  const p = state.settings.captionSource === "file" ? state.settings.srtFile : null;
  if (!p || fileCues.path === p) return;
  try {
    fileCues = { path: p, cues: await api.srtCues(p) };
  } catch {
    fileCues = { path: p, cues: [] };
  }
  layoutCrop();
}

// Draws the montage the export produces: two crops stacked, the seam, the title and the caption,
// at the export's proportions.
function drawPair() {
  const canvas = $("pair-preview");
  const c = selectedClip();
  const box = $("player").getBoundingClientRect();
  const ratio = ASPECT_RATIOS[state.settings.aspect];
  let ch = box.height, cw = ch * ratio;
  if (cw > box.width) { cw = box.width; ch = cw / ratio; }
  const dpr = window.devicePixelRatio || 1;
  Object.assign(canvas.style, { width: `${cw}px`, height: `${ch}px`, left: `${(box.width - cw) / 2}px`, top: `${(box.height - ch) / 2}px` });
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  canvas.hidden = false;
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  const outH = LascaShared.ASPECTS[state.settings.aspect].h;
  const k = H / outH; // export pixels → canvas pixels
  const split = LascaShared.halfHeights(outH)[0] * k;
  const win = pairWindows(c, video.currentTime);
  if (!win) {
    ctx.fillStyle = "#9aa0ab";
    ctx.font = `${Math.round(14 * dpr)}px "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(c?.faces?.busy ? "Procurando rostos…" : "Montando a prévia…", W / 2, H / 2);
    return;
  }
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(video, win.top.x, win.top.y, win.top.w, win.top.h, 0, 0, W, split);
  ctx.drawImage(video, win.bottom.x, win.bottom.y, win.bottom.w, win.bottom.h, 0, split, W, H - split);
  const seam = LascaShared.seamHeight(outH) * k;
  ctx.fillStyle = "rgba(11,11,14,.9)";
  ctx.fillRect(0, split - seam / 2, W, seam);
  const title = (c.title || "").trim();
  if (title) {
    const size = 1080 * 0.055 * k, pad = size * 0.45;
    ctx.font = `bold ${size}px "Segoe UI", Arial, sans-serif`;
    const tw = ctx.measureText(title).width;
    ctx.fillStyle = "rgba(17,17,17,.72)";
    ctx.fillRect((W - tw) / 2 - pad, H * 0.11 - pad, tw + 2 * pad, size + 2 * pad);
    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(title, W / 2, H * 0.11);
  }
  // With two people stacked, the caption sits on the seam.
  drawCaption(ctx, W, H, ratio, H / 2);
}

// The caption the export burns in at the video's current time, drawn on a canvas W×H pixels at the
// export's proportions, its lines centred on height y (or, with bottom, the last line ending there).
// "Palavra por palavra" colours the word being said.
// libass reads FontSize as the font's whole line (ascent + descent, Windows' way), not its em: in Segoe
// UI that line is 1.33 em (winAscent 2210 + winDescent 514 over 2048 units), so the em is size / 1.33,
// one line is `size` tall and its baseline sits 2210/2724 of it down.
const CAPTION_LINE = (2210 + 514) / 2048, CAPTION_ASCENT = 2210 / (2210 + 514);
function drawCaption(ctx, W, H, ratio, y, bottom = false) {
  const words = captionWordsAt(video.currentTime);
  const caption = words !== undefined ? (words ? words.words.join(" ") : "") : captionAt(video.currentTime);
  if (!caption) return;
  const short = state.settings.captionStyle !== "frases";
  const unit = H / 288; // libass sizes are relative to a 288-line canvas
  const size = unit * (short ? (ratio < 1 ? 20 : 24) : (ratio < 1 ? 14 : 18));
  ctx.font = `${short ? 900 : 700} ${size / CAPTION_LINE}px "Segoe UI Black", "Segoe UI", sans-serif`;
  ctx.textBaseline = "alphabetic";
  ctx.lineJoin = "round";
  ctx.lineWidth = unit * (short ? 2.5 : 2) * 2;
  ctx.strokeStyle = "#000";
  // Like libass, a line too wide for the frame breaks in two lines of similar width.
  const max = W * (1 - 20 / 384);
  const all = caption.split(" ");
  let lines = [all];
  if (ctx.measureText(caption).width > max) {
    let best = null;
    for (let i = 1; i < all.length; i++) {
      const pair = [all.slice(0, i), all.slice(i)];
      const wide = Math.max(...pair.map((l) => ctx.measureText(l.join(" ")).width));
      if (!best || wide < best.wide) best = { pair, wide };
    }
    if (best) lines = best.pair;
  }
  let index = 0; // of the first word of the line, to find the word being said
  lines.forEach((line, i) => {
    const text = line.join(" ");
    const top = bottom ? y - lines.length * size : y - (lines.length * size) / 2;
    const ly = top + i * size + CAPTION_ASCENT * size;
    // Like fillText's maxWidth: a line still too wide is squeezed to fit.
    const full = ctx.measureText(text).width, k = Math.min(1, max / full);
    ctx.save();
    ctx.translate(W / 2, ly);
    ctx.scale(k, 1);
    ctx.textAlign = "left";
    ctx.strokeText(text, -full / 2, 0);
    let x = -full / 2;
    line.forEach((w, j) => {
      ctx.fillStyle = words && index + j === words.on ? LascaShared.WORD_HIGHLIGHT : "#fff";
      ctx.fillText(w, x, 0);
      x += ctx.measureText(`${w} `).width;
    });
    ctx.restore();
    index += line.length;
  });
}

// The caption over the crop frame of a framing that isn't "Duas pessoas", where the export places it.
function layoutCaption(x, y, cw, ch) {
  const canvas = $("caption-preview");
  if (state.settings.captionSource === "none" || !cw) { canvas.hidden = true; return; }
  const dpr = window.devicePixelRatio || 1;
  Object.assign(canvas.style, { left: `${x}px`, top: `${y}px`, width: `${cw}px`, height: `${ch}px` });
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  canvas.hidden = false;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const short = state.settings.captionStyle !== "frases";
  const ratio = ASPECT_RATIOS[state.settings.aspect];
  // Alignment=2 (bottom centre) with MarginV, as in renderClip(): the last line ends that far up.
  drawCaption(ctx, canvas.width, canvas.height, ratio, canvas.height - (canvas.height / 288) * Math.round(288 * (short ? 0.28 : 0.08)), true);
}

function toggleSwap(c) {
  applyEdit(c, { type: "toggleSwap" });
  renderFaceNote(c);
  if (state.selected !== c.id) select(c.id, false);
  layoutCrop();
}

function setFraming(c, mode) {
  applyEdit(c, { type: "setFraming", mode });
  const li = document.querySelector(`.clip[data-id="${c.id}"]`);
  if (li) {
    li.querySelectorAll(".framing button").forEach((b) => b.classList.toggle("on", b.dataset.mode === mode));
    li.querySelector(".focus").hidden = mode !== "manual";
  }
  if (c.faces?.error) c.faces = null;
  renderFaceNote(c);
  if (state.selected !== c.id) select(c.id, false);
  layoutCrop();
  queueFaces();
}

// ---------- Timeline (the episode strip) ----------

// Height of the band along the bottom of the strip where the clips show as yellow marks (styles.css
// .region::after uses the same).
const STRIP_MARKS = 16;

function drawWave() {
  const canvas = $("wave");
  const rect = canvas.getBoundingClientRect();
  if (!rect.width) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, rect.width, rect.height);

  const d = state.video?.duration || 1;
  const loud = state.analysis?.loudness;
  if (loud?.length) {
    const lo = -60, hi = Math.max(-10, ...loud);
    // Bars grow up from above the clip marks (the "lascas" along the bottom of the strip).
    ctx.fillStyle = token("--wave");
    const base = rect.height - STRIP_MARKS, room = base - 8;
    const bw = rect.width / loud.length;
    loud.forEach((v, i) => {
      const n = Math.max(0, (v - lo) / (hi - lo));
      const bh = Math.max(1, n * room);
      ctx.fillRect(i * bw, base - bh, Math.max(1, bw - (bw > 3 ? 1 : 0)), bh);
    });
    ctx.fillStyle = token("--cut");
    for (const t of state.analysis.cuts) ctx.fillRect((t / d) * rect.width, 0, 1.5, 6);
  } else {
    ctx.fillStyle = token("--muted");
    ctx.font = "12.5px 'Segoe UI Variable', 'Segoe UI', sans-serif";
    ctx.textAlign = "left";
    ctx.fillText(state.video ? "A energia do áudio aparece aqui depois de “Encontrar momentos”." : "", 14, (rect.height - STRIP_MARKS) / 2 + 4);
  }
}

function renderRegions() {
  const d = state.video?.duration || 1;
  const box = $("regions");
  box.innerHTML = "";
  state.clips.forEach((c, i) => {
    const { start, end } = shownEdges(c);
    const el = document.createElement("div");
    el.className = `region${c.enabled ? "" : " off"}${c.id === state.selected ? " sel" : ""}`;
    el.style.left = `${(start / d) * 100}%`;
    el.style.width = `${((end - start) / d) * 100}%`;
    el.dataset.id = c.id;
    el.innerHTML = `<span class="num">${i + 1}</span><div class="handle l" data-edge="start"></div><div class="handle r" data-edge="end"></div>`;
    // Marks inside the clip's mark, placed in % of it.
    const at = (t) => `${((t - start) / (end - start)) * 100}%`, span = (a, b) => `left:${at(a)};width:${((b - a) / (end - start)) * 100}%`;
    // Where the hook phrase sits inside the clip, once it is on.
    const hook = activeHook(c);
    if (hook) el.insertAdjacentHTML("afterbegin", `<i class="hook-mark" title="Gancho: toca antes do corte" style="${span(hook.start, hook.end)}"></i>`);
    // The stretches taken out of the middle (ticket 45), crossed out; the start being marked, a line.
    for (const r of LascaShared.tidyRemoved(LascaShared.removedOf(c), start, end)) {
      el.insertAdjacentHTML("afterbegin", `<i class="removed-mark" style="${span(r.start, r.end)}"></i>`);
    }
    if (cutMark?.id === c.id && cutMark.t >= start && cutMark.t <= end) {
      el.insertAdjacentHTML("afterbegin", `<i class="cut-mark" style="left:${at(cutMark.t)}"></i>`);
    }
    box.appendChild(el);
  });
}

const timeline = $("timeline");
let drag = null;
timeline.addEventListener("pointerdown", (e) => {
  if (!state.video) return;
  const rect = timeline.getBoundingClientRect();
  const t = ((e.clientX - rect.left) / rect.width) * state.video.duration;
  const handle = e.target.closest(".handle");
  const region = e.target.closest(".region");
  if (handle) {
    const clip = state.clips.find((c) => c.id === Number(region.dataset.id));
    select(clip.id, false);
    drag = { clip, edge: handle.dataset.edge, start: clip.start, end: clip.end };
    capture(e);
    return;
  }
  // A click on a clip's mark selects it and brings its card into view.
  if (region) {
    select(Number(region.dataset.id), false);
    document.querySelector(`.clip[data-id="${region.dataset.id}"]`)?.scrollIntoView({ block: "nearest" });
  }
  state.playUntil = null;
  state.playThen = null;
  seek(t);
  drag = { scrub: true };
  capture(e);
});
function capture(e) {
  try { timeline.setPointerCapture(e.pointerId); } catch { /* not a live pointer (a synthetic event) */ }
}
timeline.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const rect = timeline.getBoundingClientRect();
  const t = Math.max(0, Math.min(state.video.duration, ((e.clientX - rect.left) / rect.width) * state.video.duration));
  if (drag.scrub) return seek(t);
  // Only the drawing follows the pointer (a draft of the edges); the clip changes once, on release.
  if (drag.edge === "start") drag.start = Math.min(t, drag.end - MIN_CLIP);
  else drag.end = Math.max(t, drag.start + MIN_CLIP);
  seek(drag[drag.edge]);
  renderRegions();
  updateClipRange(drag.clip);
});
timeline.addEventListener("pointerup", (e) => {
  const done = drag;
  drag = null;
  if (!done?.clip) return;
  const { stale } = applyEdit(done.clip, { type: "moveEdge", edge: done.edge, t: done[done.edge], free: e.altKey });
  renderClips();
  renderRegions();
  if (stale.thumb) loadThumbs();
  if (stale.track) queueFaces();
});
// While an edge is dragged, the clip is drawn with the drag's draft edges.
function shownEdges(c) {
  return drag?.clip === c ? { start: drag.start, end: drag.end } : c;
}

// ---------- Clip list ----------

function select(id, seekToStart = true) {
  state.selected = id;
  const c = selectedClip();
  if (c && seekToStart) seek(c.start);
  renderRegions();
  document.querySelectorAll(".clip").forEach((el) => el.classList.toggle("sel", Number(el.dataset.id) === id));
  scheduleProject();
  layoutCrop();
}

function updateClipRange(c) {
  const el = document.querySelector(`.clip[data-id="${c.id}"]`);
  if (!el) return;
  const { start, end } = shownEdges(c);
  el.querySelector(".range").textContent = `${fmt(start)} – ${fmt(end)}`;
  // The hook counts in the clip's duration, as in the exported video; what was taken out doesn't.
  const kept = LascaShared.clipLength({ start, end, removed: LascaShared.tidyRemoved(LascaShared.removedOf(c), start, end) });
  el.querySelector(".dur").textContent = `${Math.round(kept + hookLength(c))} s${activeHook(c) ? " com gancho" : ""}`;
  // Ticket 30: whether the clip ends in a pause or with someone still talking (needs word timing).
  const ending = el.querySelector(".ending"), kind = LascaShared.endKind(spokenCues(), end);
  ending.textContent = kind === "pausa" ? "Termina numa pausa" : kind === "fala" ? "Termina no meio da fala" : "";
  ending.className = `ending ${kind ?? ""}`;
}

// ---------- Gancho no início ----------

// The hook's rules live in LascaShared; this file applies what its actions return and redraws.
const activeHook = (c) => LascaShared.activeHook(c);
function hookLength(c) {
  const h = activeHook(c);
  return h ? h.end - h.start : 0;
}
const hookCues = (c, h) => spokenCues().filter((q) => q.end > h.start + 0.05 && q.start < h.end - 0.05);
const seconds = (s) => `${s.toFixed(1).replace(".", ",")} s`;
const hookNotes = new Map(); // clip id → why the hook couldn't be turned on, or what turning it on changed
const sameSpan = (x, y) => Boolean(x && y && x.start === y.start && x.end === y.end);
let hookWordsOpen = null; // id of the clip whose "Escolher na transcrição" list is open
let hookAnchor = null; // { id, a, b }: the first word (or line) clicked in that list, waiting for the last

// Without a key, the local search's clips get a phrase picked by what is said, then by the audio's
// energy (never turned on). Clips the AI picked keep its choice, and a clip that already has a phrase keeps it.
function suggestHooks(clips) {
  const loudness = state.analysis?.loudness;
  if (!state.transcript || !loudness) return;
  const cues = spokenCues();
  for (const c of clips) applyEdit(c, { type: "suggestHook", hook: LascaMoments.hook(c, cues, loudness, state.transcript.language) });
}

// The card always shows the phrase and where it comes from in the clip, on or off; "Trocar a frase"
// lists the clip's own lines, so the hook can only come from inside it.
function renderHook(li, c) {
  const box = li.querySelector(".hook");
  if (!box || !box.querySelector(".hook-on")) return;
  const on = Boolean(activeHook(c));
  box.classList.toggle("on", on);
  const toggle = li.querySelector(".hook-on");
  toggle.checked = on;
  const inside = LascaShared.hookInside(c, c.hook);
  toggle.disabled = !inside;
  li.querySelector(".hook-label").textContent = on ? "Gancho no início"
    : sameSpan(c.hook, c.hookAi) ? "Gancho sugerido pela IA"
    : sameSpan(c.hook, c.hookAuto) ? `Gancho sugerido pela Lasca${c.hookAuto.why ? `: ${c.hookAuto.why}` : ""}` : "Gancho no início";
  const p = li.querySelector(".hook-text");
  if (c.hook) {
    p.innerHTML = `<q></q> <span class="hook-where"></span>`;
    p.querySelector("q").textContent = LascaShared.hookText(spokenCues(), c.hook) || "(sem texto na legenda)";
    p.querySelector(".hook-where").textContent = inside
      ? `· aos ${fmt(c.hook.start - c.start)} do corte, ${seconds(c.hook.end - c.hook.start)}${on ? ". Depois, o corte segue do começo." : ""}`
      : `· em ${fmt(c.hook.start)} do vídeo, fora do corte`;
  } else {
    p.textContent = "Escolha uma frase forte do corte para abrir o vídeo como um teaser.";
  }
  const pick = li.querySelector(".hook-pick");
  pick.innerHTML = `<option value="">${c.hook ? "Trocar a frase…" : "Escolher a frase…"}</option>`;
  if (c.hookAi && !sameSpan(c.hook, c.hookAi)) {
    pick.add(new Option("Voltar à sugestão da IA", `${c.hookAi.start}|${c.hookAi.end}`));
  }
  if (c.hookAuto && !sameSpan(c.hook, c.hookAuto)) {
    pick.add(new Option("Voltar à sugestão da Lasca", `${c.hookAuto.start}|${c.hookAuto.end}`));
  }
  for (const q of hookCues(c, c)) {
    const text = q.text.length > 48 ? `${q.text.slice(0, 47)}…` : q.text;
    pick.add(new Option(`${fmt(Math.max(0, q.start - c.start))} · ${text}`, `${Math.max(c.start, q.start)}|${Math.min(c.end, q.end)}`));
  }
  pick.hidden = pick.options.length < 2;
  renderHookWords(li, c);
  const note = li.querySelector(".hook-note");
  note.textContent = hookNotes.get(c.id) ?? "";
  note.hidden = !note.textContent;
}

// "Escolher na transcrição": the clip's words (or whole lines, for a transcript without word timing),
// a line of the transcript per row; clicking the first and then the last word makes the phrase.
function renderHookWords(li, c) {
  const box = li.querySelector(".hook-words");
  if (!box) return;
  const cues = spokenCues();
  const units = LascaShared.hookUnits(cues, c.start, c.end);
  const words = LascaShared.hasWordTiming(cues);
  const anchor = hookAnchor?.id === c.id ? hookAnchor : null;
  box.innerHTML = `<span class="hook-words-hint">${anchor ? `Agora clique na última ${words ? "palavra" : "fala"} da frase.` : `Clique na primeira ${words ? "palavra" : "fala"} da frase.`}</span>`;
  let row = null, cue = -1;
  for (const u of units) {
    if (u.cue !== cue) { cue = u.cue; row = document.createElement("span"); row.className = "hw-row"; box.append(row); }
    const b = document.createElement("button");
    b.className = "hw";
    b.dataset.a = Math.max(c.start, u.a);
    b.dataset.b = Math.min(c.end, u.b);
    b.textContent = u.text;
    b.classList.toggle("in", LascaShared.saidInHook(u, c.hook));
    b.classList.toggle("anchor", Boolean(anchor && Number(b.dataset.a) === anchor.a));
    row.append(b, " ");
  }
}
function pickHookWord(c, a, b) {
  if (hookAnchor?.id !== c.id) {
    hookAnchor = { id: c.id, a, b };
    hookNotes.delete(c.id);
    return renderClips();
  }
  const hook = { start: Math.min(hookAnchor.a, a), end: Math.max(hookAnchor.b, b) };
  hookAnchor = null;
  editHookAndRedraw(c, { type: "pickHook", hook });
}

function setHookOn(c, on) {
  editHookAndRedraw(c, { type: on ? "turnHookOn" : "turnHookOff" });
}

function setHook(c, hook) {
  editHookAndRedraw(c, { type: "swapHook", hook });
}

// A hook that now opens the video (or stops opening it) can move the clip's end, so everything that
// draws the clip is redrawn; a change of phrase alone (or a refused one) only touches the card.
function editHookAndRedraw(c, intent) {
  const { stale } = applyEdit(c, intent);
  renderClips();
  if (!stale.export) return;
  renderRegions();
  if (stale.track) queueFaces();
  if (c.id === state.selected) layoutCrop();
}

// Each card's thumbnail has the export's format: the frame it was taken from (2 s in), cropped where
// the clip's crop is then. CSS cover + a position of p% crops (width − crop) × p from the left, like
// the export.
function sizeThumbs() {
  const r = ASPECT_RATIOS[state.settings.aspect];
  const w = Math.min(92, 104 * r);
  $("clips").style.setProperty("--thumb-w", `${Math.round(w)}px`);
  $("clips").style.setProperty("--thumb-h", `${Math.round(w / r)}px`);
}
function frameThumb(li, c) {
  const at = c.start + Math.min(2, (c.end - c.start) / 2);
  li.querySelector(".thumb").style.backgroundPosition = c.framing === "duas" ? "center" : `${(clipFocus(c, at) * 100).toFixed(1)}% center`;
}

function renderClips() {
  markStaleExports();
  const list = $("clips");
  sizeThumbs();
  $("clip-count").textContent = state.clips.length;
  if (!state.clips.length) {
    list.innerHTML = `<li class="clips-empty">Use "Encontrar momentos" ou marque um corte manual na linha do tempo.</li>`;
  } else {
    list.innerHTML = "";
    state.clips.forEach((c, i) => {
      const li = document.createElement("li");
      li.className = `clip${c.id === state.selected ? " sel" : ""}${c.enabled ? "" : " off"}`;
      li.dataset.id = c.id;
      const stateMark = c.status === "done" ? `<div class="state ok">✓</div>` : c.status === "error" ? `<div class="state err">!</div>` : "";
      li.innerHTML = `
        <div class="thumb"><span class="n">${i + 1}</span>${stateMark}<span class="face-warn" title="Nenhum rosto em parte do corte" hidden>sem rosto</span></div>
        <div class="info">
          <div class="top">
            <span class="range"></span><span class="dur"></span><span class="ending"></span>
            <input type="checkbox" class="enable" title="Incluir na exportação" ${c.enabled ? "checked" : ""} />
          </div>
          ${LascaShared.removedOf(c).length ? `<p class="removed">Tirados: ${LascaShared.removedOf(c).map((r, k) => `<button class="link restore" data-index="${k}" title="Devolve este trecho ao corte">${fmt(r.start)}–${fmt(r.end)} ✕</button>`).join(" ")}</p>` : ""}
          ${c.score !== null ? `<div class="score" title="${c.source === "ia" ? `Posição ${c.rank} na escolha da IA` : c.rank ? `Posição ${c.rank} na busca local` : "Energia relativa"}"><i style="width:${Math.round(20 + c.score * 80)}%"></i></div>` : ""}
          ${c.reason ? `<p class="reason"></p>` : ""}
          <div class="rating">
            <div class="seg" title="Fica só no projeto: não muda o vídeo nem a busca">
              <button data-rating="gostei">Gostei</button>
              <button data-rating="nao-gostei">Não gostei</button>
            </div>
            ${c.rating ? `<input type="text" class="rating-why" placeholder="Por quê? (opcional)" maxlength="120" />` : ""}
          </div>
          <input type="text" class="title" placeholder="Título na tela (opcional)" maxlength="${LascaClip.TITLE_MAX}" />
        </div>
        ${state.transcript ? `<p class="speech"></p><button class="link fix-speech" title="Corrige o texto de cada fala, sem mudar os tempos">${speechOpen === c.id ? "Fechar correção" : "Corrigir legenda"}</button>` : ""}
        ${state.transcript && speechOpen === c.id ? `<ol class="speech-edit"></ol>` : ""}
        ${c.hook || state.transcript ? `<div class="hook">
          <label class="hook-toggle" title="Toca a frase antes do corte, como um teaser; depois o corte segue na ordem em que tudo aconteceu"><input type="checkbox" class="hook-on" /> <span class="hook-label"></span></label>
          <p class="hook-text"></p>
          <select class="hook-pick" title="Troca a frase que abre o vídeo por outra fala deste corte"></select>
          <button class="link hook-words-open" title="Escolhe a frase clicando na primeira e na última palavra">${hookWordsOpen === c.id ? "Fechar a transcrição" : "Escolher na transcrição"}</button>
          ${hookWordsOpen === c.id ? `<p class="hook-words"></p>` : ""}
          <p class="hook-note" hidden></p>
        </div>` : `<div class="hook">
          <span class="hook-label">Gancho no início</span>
          <p class="hook-text">Para escolher a frase que abre o vídeo, gere as legendas: a Lasca sugere uma frase pelo que é dito e pela energia do áudio, e você pode trocar por qualquer fala do corte.</p>
          <button class="link hook-transcribe">Gerar legendas</button>
        </div>`}
        <div class="more">
          <span>Enquadramento</span>
          <div class="seg framing" title="Como o recorte vertical é posicionado">
            <button data-mode="rosto">Seguir o rosto</button>
            <button data-mode="duas" title="Uma câmera aberta com duas pessoas: a da esquerda em cima, a da direita embaixo">Duas pessoas</button>
            <button data-mode="fala" title="Uma câmera aberta com duas ou mais pessoas: o recorte vai para quem está falando">Quem fala</button>
            <button data-mode="manual">Manual</button>
          </div>
          <button class="ghost small swap" title="Troca quem fica em cima e quem fica embaixo" hidden>⇅ Inverter</button>
          <input type="range" class="focus" min="0" max="1" step="0.01" title="Posição do recorte" />
          <p class="face-note" hidden></p>
          <div class="talk" hidden></div>
          <button class="ghost small suggest-follow" hidden>Usar "Seguir o rosto"</button>
          <div class="actions">
            <button class="ghost small play">▶ Tocar</button>
            <button class="ghost small next-part" title="Cria um corte que começa onde este termina, com a mesma duração">Criar parte ${c.part + 1}</button>
            <button class="ghost small del" title="Remover (Delete)">Remover</button>
          </div>
        </div>
        <div class="post">
          <label>Descrição do post
            <textarea class="description" rows="3" placeholder="Texto que acompanha o corte na publicação (opcional)"></textarea>
          </label>
          <label>Hashtags
            <input type="text" class="hashtags" placeholder="#podcast #assunto" />
          </label>
          <button class="ghost small copy-post" title="Copia a descrição e as hashtags">Copiar descrição</button>
        </div>
        ${c.status === "error" ? `<div class="err-msg"></div>` : ""}
        ${c.status === "done" ? `<button class="link done-link">Mostrar arquivo na pasta</button>` : ""}`;
      if (c.thumb) li.querySelector(".thumb").style.backgroundImage = `url(${c.thumb})`;
      frameThumb(li, c);
      li.querySelector(".title").value = c.title;
      li.querySelector(".description").value = c.description ?? "";
      li.querySelector(".hashtags").value = c.hashtags ?? "";
      li.querySelector(".focus").value = c.focus;
      li.querySelector(".focus").hidden = c.framing !== "manual";
      li.querySelectorAll(".framing button").forEach((b) => b.classList.toggle("on", b.dataset.mode === c.framing));
      if (c.status === "error") li.querySelector(".err-msg").textContent = c.error;
      if (c.reason) li.querySelector(".reason").textContent = c.rank ? `${c.rank}º · ${c.reason}` : c.reason;
      li.querySelectorAll(".rating button").forEach((b) => {
        b.classList.toggle("on", b.dataset.rating === c.rating);
        b.setAttribute("aria-pressed", b.dataset.rating === c.rating);
      });
      if (c.rating) li.querySelector(".rating-why").value = c.ratingWhy;
      const speech = li.querySelector(".speech");
      if (speech) speech.textContent = clipSpeech(c) || "(sem fala neste trecho)";
      if (state.transcript && speechOpen === c.id) renderSpeechEditor(li.querySelector(".speech-edit"), c);
      renderHook(li, c);
      list.appendChild(li);
      updateClipRange(c);
      renderFaceNote(c);
    });
  }
  renderFacesProgress();
  updateExportButton();
  scheduleProject();
}

$("clips").addEventListener("click", (e) => {
  const li = e.target.closest(".clip");
  if (!li) return;
  const c = state.clips.find((x) => x.id === Number(li.dataset.id));
  if (e.target.closest(".play")) return playClip(c);
  if (e.target.closest(".del")) return removeClip(c.id);
  if (e.target.closest(".next-part")) return addNextPart(c);
  const restore = e.target.closest(".restore");
  if (restore) {
    applyEdit(c, { type: "restoreStretch", index: Number(restore.dataset.index) });
    return renderAll();
  }
  const rating = e.target.closest(".rating button");
  if (rating) {
    applyEdit(c, { type: "rate", rating: rating.dataset.rating });
    return renderClips();
  }
  const mode = e.target.closest(".framing button");
  if (mode) return setFraming(c, mode.dataset.mode);
  if (e.target.closest(".swap")) return toggleSwap(c);
  if (e.target.closest(".suggest-follow")) return setFraming(c, "rosto");
  const seg = e.target.closest(".talk-seg");
  if (seg) {
    const tn = c.track.shots[Number(seg.dataset.shot)].turns[Number(seg.dataset.turn)];
    const same = talkOpen?.id === c.id && talkOpen.shot === Number(seg.dataset.shot) && talkOpen.turn === Number(seg.dataset.turn);
    talkOpen = same ? null : { id: c.id, shot: Number(seg.dataset.shot), turn: Number(seg.dataset.turn) };
    if (state.selected !== c.id) select(c.id, false);
    seek(c.start + tn.start + 0.05);
    return renderFaceNote(c);
  }
  const who = e.target.closest(".talk-who, .talk-auto");
  if (who && talkOpen) {
    const tn = c.track.shots[talkOpen.shot].turns[talkOpen.turn];
    return setSpeaker(c, c.start + tn.start, c.start + tn.end, who.classList.contains("talk-auto") ? null : Number(who.dataset.x));
  }
  if (e.target.closest(".done-link")) return api.reveal(c.output);
  if (e.target.closest(".hook-transcribe")) return $("btn-transcribe").click();
  if (e.target.closest(".hook-words-open")) {
    hookWordsOpen = hookWordsOpen === c.id ? null : c.id;
    hookAnchor = null;
    if (hookWordsOpen && state.selected !== c.id) select(c.id);
    return renderClips();
  }
  const hw = e.target.closest(".hw");
  if (hw) return pickHookWord(c, Number(hw.dataset.a), Number(hw.dataset.b));
  if (e.target.closest(".fix-speech")) {
    speechOpen = speechOpen === c.id ? null : c.id;
    if (speechOpen && state.selected !== c.id) select(c.id);
    return renderClips();
  }
  const cueRow = e.target.closest(".speech-edit li[data-key]");
  if (cueRow && e.target.closest(".cue-time")) return seek(Number(cueRow.dataset.start));
  if (cueRow && e.target.closest(".cue-undo")) return setCorrection(cueRow.dataset.key, null, cueRow);
  if (e.target.closest(".copy-post")) {
    const text = postText(c);
    if (!text) return toast("Escreva a descrição ou as hashtags antes de copiar.");
    return api.copy(text).then(() => toast("Descrição copiada."));
  }
  if (e.target.closest("input, textarea, label, select")) return;
  if (state.selected !== c.id) select(c.id);
});
$("clips").addEventListener("change", (e) => {
  const li = e.target.closest(".clip");
  if (!li) return;
  const c = state.clips.find((x) => x.id === Number(li.dataset.id));
  if (e.target.classList.contains("hook-on")) setHookOn(c, e.target.checked);
  else if (e.target.classList.contains("hook-pick") && e.target.value) {
    const [start, end] = e.target.value.split("|").map(Number);
    setHook(c, { start, end });
  }
});
$("clips").addEventListener("input", (e) => {
  const li = e.target.closest(".clip");
  if (!li) return;
  const c = state.clips.find((x) => x.id === Number(li.dataset.id));
  scheduleProject();
  if (e.target.classList.contains("cue-text")) return setCorrection(e.target.closest("li").dataset.key, e.target.value, e.target.closest("li"));
  // The title and the manual crop are in the video: the "✓ exportado" mark goes, without redrawing the
  // card the user is typing in.
  const edited = (intent) => { if (applyEdit(c, intent).stale.export) li.querySelector(".thumb .state")?.remove(); };
  if (e.target.classList.contains("title")) {
    edited({ type: "setTitle", title: e.target.value });
    if (c.framing === "duas" && c.id === state.selected) layoutCrop(); // the montage preview shows the title
  }
  if (e.target.classList.contains("rating-why")) applyEdit(c, { type: "setRatingWhy", why: e.target.value });
  if (e.target.classList.contains("description")) c.description = e.target.value;
  if (e.target.classList.contains("hashtags")) c.hashtags = e.target.value;
  if (e.target.classList.contains("focus")) {
    edited({ type: "setFocus", focus: Number(e.target.value) });
    frameThumb(li, c);
    if (state.selected !== c.id) select(c.id, false);
    layoutCrop();
  }
  if (e.target.classList.contains("enable")) {
    c.enabled = e.target.checked;
    li.classList.toggle("off", !c.enabled);
    renderRegions();
    updateExportButton();
  }
});

function removeClip(id) {
  const idx = state.clips.findIndex((c) => c.id === id);
  if (idx < 0) return;
  state.clips.splice(idx, 1);
  if (state.selected === id) state.selected = state.clips[Math.min(idx, state.clips.length - 1)]?.id ?? null;
  renderAll();
}

$("btn-toggle-all").onclick = () => {
  const all = state.clips.every((c) => c.enabled);
  state.clips.forEach((c) => (c.enabled = !all));
  renderAll();
};

function markEdge(edge, free = false) {
  const c = selectedClip();
  if (!c) return toast("Selecione um corte primeiro.");
  const { stale } = applyEdit(c, { type: "moveEdge", edge, t: video.currentTime, free });
  if (!stale.export) return;
  renderAll();
  if (stale.thumb) loadThumbs();
}

// "Tirar trecho" (X): the first press marks where the stretch starts, the second where it ends.
function cutOut(free = false) {
  const c = selectedClip();
  if (!c) return toast("Selecione um corte primeiro.");
  if (cutMark?.id !== c.id) {
    if (video.currentTime < c.start || video.currentTime > c.end) return toast("Leve o vídeo para dentro do corte e marque o começo do trecho.");
    cutMark = { id: c.id, t: video.currentTime };
    toast(`Trecho começa em ${fmt(cutMark.t)}. Vá até o fim dele e aperte X de novo (Esc cancela).`);
    return renderCutMark();
  }
  const a = cutMark.t;
  cutMark = null;
  const { stale } = applyEdit(c, { type: "removeStretch", a, b: video.currentTime, free });
  if (stale.export) renderAll();
  renderCutMark();
}
function cancelCut() {
  if (!cutMark) return;
  cutMark = null;
  renderCutMark();
}
function renderCutMark() {
  $("btn-cut-out").firstChild.textContent = cutMark ? "Tirar até aqui " : "Tirar trecho ";
  $("btn-cut-out").classList.toggle("on", Boolean(cutMark));
  renderRegions();
}

function addManualClip() {
  if (!state.video) return;
  const len = Number($("opt-min").value);
  const start = Math.min(video.currentTime, Math.max(0, state.video.duration - MIN_CLIP));
  placeClip(newClip(start, Math.min(state.video.duration, start + len), { manual: true }));
}
function placeClip(c) {
  state.clips.push(c);
  LascaClip.order(state.clips);
  state.selected = c.id;
  renderAll();
  loadThumbs();
}
function addNextPart(c) {
  const { start, end, extra, toast: refused } = LascaClip.nextPart(c, clipContext());
  if (refused) return toast(refused);
  placeClip(newClip(start, end, extra));
  seek(start);
}

$("btn-mark-in").onclick = () => markEdge("start");
$("btn-mark-out").onclick = (e) => markEdge("end", e.altKey); // Alt: no pull to a pause
$("btn-cut-out").onclick = (e) => cutOut(e.altKey); // Alt: the start is not pulled to a pause
$("btn-new-clip").onclick = addManualClip;

document.addEventListener("keydown", (e) => {
  if (!state.video || state.tab !== "editor" || document.querySelector("dialog[open]") || e.target.closest("input:not([type=checkbox]):not([type=range]), select, textarea")) return;
  const k = e.key.toLowerCase();
  if (k === " ") { e.preventDefault(); togglePlay(); }
  else if (k === "i") markEdge("start");
  else if (k === "o") markEdge("end", e.altKey);
  else if (k === "x") cutOut(e.altKey);
  else if (k === "escape") cancelCut();
  else if (k === "n") addManualClip();
  else if (k === "arrowleft") seek(video.currentTime - (e.shiftKey ? 10 : 2));
  else if (k === "arrowright") seek(video.currentTime + (e.shiftKey ? 10 : 2));
  else if ((k === "delete" || k === "backspace") && state.selected && !state.busy.exporting) removeClip(state.selected);
});

// ---------- Export ----------

function bindSeg(id, key, attr) {
  $(id).addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    state.settings[key] = b.dataset[attr];
    $(id).querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    layoutCrop();
    savePrefs();
    if (key === "aspect") { state.clips.forEach(renderFaceNote); queueFaces(); sizeThumbs(); }
  });
}
bindSeg("aspect", "aspect", "aspect");
bindSeg("quality", "quality", "quality");

// ---------- Captions ----------

async function loadModels() {
  const models = await api.whisperModels();
  for (const sel of [$("opt-model"), $("dl-model")]) {
    const current = sel.value || prefs[sel.id === "opt-model" ? "model" : "dlModel"] || "small";
    sel.innerHTML = models
      .map((m) => `<option value="${m.key}">${m.label} · ${m.installed ? "baixado" : m.size} · ${m.note}</option>`)
      .join("");
    sel.value = models.some((m) => m.key === current) ? current : "small";
  }
}

function updateCaptionSource() {
  const s = state.settings;
  const sel = $("caption-source");
  const auto = sel.querySelector('option[value="auto"]');
  auto.disabled = !state.transcript;
  auto.textContent = state.transcript ? "Automática (Whisper)" : "Automática (gere antes)";
  sel.querySelector('option[value="file"]').textContent = s.srtFile ? `Arquivo: ${s.srtFile.split(/[\\/]/).pop()}` : "Arquivo .srt…";
  sel.value = s.captionSource;
  $("srt-path").textContent = s.captionSource === "file" ? s.srtFile : "";
  $("caption-style").hidden = s.captionSource === "none";
  updateCaptionWarn();
  loadFileCues();
  scheduleProject();
  layoutCrop(); // the "Duas pessoas" preview shows the caption
}

$("caption-source").onchange = async (e) => {
  const v = e.target.value;
  if (v === "file") {
    const p = await api.pickSrt();
    if (p) state.settings.srtFile = p;
    state.settings.captionSource = state.settings.srtFile ? "file" : state.settings.captionSource;
  } else state.settings.captionSource = v;
  updateCaptionSource();
  savePrefs();
};
$("caption-style").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  state.settings.captionStyle = b.dataset.style;
  $("caption-style").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
  updateCaptionWarn();
  layoutCrop();
  savePrefs();
});

// "Palavra por palavra" needs the time of each word, which a transcript made before it existed and an
// .srt file don't have: say so, and that those captions come out as "Curtas".
function updateCaptionWarn() {
  const el = $("caption-warn");
  el.textContent = LascaCaptions.warning(state.settings, state.transcript);
  el.title = el.textContent;
  el.hidden = !el.textContent;
}

// What the export burns in: the corrected transcript as cues, or the user's .srt file as a path.
const exportCaptions = () => LascaCaptions.burned(state.settings, state.transcript, state.corrections);

// Transcribes the open video with the caption panel's model and language (cached per video).
// Resolves with the transcript, or null if the user opened another video meanwhile.
async function transcribeVideo() {
  const btn = $("btn-transcribe");
  setBusy(btn, "Gerando legendas…");
  $("btn-cancel-transcribe").hidden = false;
  setProgress($("transcribe-progress"), 0, "Começando…");
  const source = state.video.path;
  try {
    const options = { model: $("opt-model").value, language: $("opt-language").value };
    const res = await api.transcribe({ file: source, duration: state.video.duration, options });
    if (state.video?.path !== source) return null;
    const before = state.transcript;
    state.transcript = { srtPath: res.srtPath, cues: res.cues, ...options };
    // What the corrections become with this transcription, and a note when some wait for another one.
    const arrived = LascaCaptions.arrive(before, state.corrections, state.transcript);
    state.corrections = arrived.corrections;
    state.settings.captionSource = "auto";
    updateCaptionSource();
    suggestHooks(state.clips);
    $("transcribe-status").textContent = `Legendas prontas: ${res.cues.length} fala${res.cues.length === 1 ? "" : "s"}${res.cached ? " (já estavam salvas)" : ""}${correctionsNote()}. Elas entram em todos os cortes exportados.${arrived.note}`;
    renderClips();
    return res;
  } finally {
    $("transcribe-progress").hidden = true;
    $("btn-cancel-transcribe").hidden = true;
    setBusy(btn, null);
    setEnabled(btn, state.video?.hasAudio);
    loadModels();
  }
}

$("btn-transcribe").onclick = async () => {
  if (!state.video) return;
  try {
    if (await transcribeVideo()) toast("Legendas geradas.");
  } catch (e) {
    if (isCanceled(e)) toast("Transcrição cancelada.");
    else toast(`A transcrição falhou: ${ipcMessage(e)}`, "error");
  }
};
$("btn-cancel-transcribe").onclick = () => api.cancelTranscribe();
api.onTranscribeProgress((p) => setProgress($("transcribe-progress"), p.progress, `${p.stage} · ${Math.round(p.progress * 100)}%`));

// What is said inside a clip, for the clip card.
function clipSpeech(c) {
  return spokenCues().filter((q) => q.end > c.start && q.start < c.end).map((q) => q.text).join(" ");
}

// ---------- Caption corrections ----------

// The rules live in LascaCaptions (captions.js); these read them for the page's own transcript.
const currentCorrections = () => LascaCaptions.current(state.transcript, state.corrections);
const spokenCues = () => LascaCaptions.spoken(state.transcript, state.corrections);
const correctionsNote = () => LascaCaptions.note(state.transcript, state.corrections);

let speechOpen = null; // id of the clip whose speech editor is open

// One row per cue inside the clip, with the original timing; an erased cue stays listed so it can be typed again.
function renderSpeechEditor(ol, c) {
  const fixes = currentCorrections();
  const cues = state.transcript.cues.filter((q) => q.end > c.start && q.start < c.end);
  if (!cues.length) { ol.innerHTML = `<li class="cue-none">Não há fala neste trecho.</li>`; return; }
  for (const q of cues) {
    const key = LascaShared.cueKey(q);
    const li = document.createElement("li");
    li.dataset.key = key;
    li.dataset.start = q.start;
    li.innerHTML = `<button class="link cue-time" title="Ir para esta fala"></button><textarea class="cue-text" rows="2" spellcheck="true" placeholder="(apagada: não aparece na legenda)"></textarea><button class="ghost small cue-undo" title="Volta ao texto do Whisper">Desfazer</button>`;
    li.querySelector(".cue-time").textContent = fmt(q.start, true);
    li.querySelector(".cue-text").value = key in fixes ? fixes[key] : q.text;
    li.title = `Whisper: ${q.text}`;
    markCueRow(li, key in fixes);
    ol.appendChild(li);
  }
}
function markCueRow(li, fixed) {
  li.classList.toggle("fixed", fixed);
  li.querySelector(".cue-undo").hidden = !fixed;
}

// Stores (or with null, removes) the correction of one cue and refreshes what shows the speech,
// without redrawing the cards, so typing keeps its place.
function setCorrection(key, text, row) {
  const t = state.transcript;
  const cue = t?.cues.find((q) => LascaShared.cueKey(q) === key);
  if (!cue) return;
  state.corrections = LascaCaptions.fix(t, state.corrections, key, text);
  if (row) {
    if (text === null) row.querySelector(".cue-text").value = cue.text;
    markCueRow(row, key in currentCorrections());
  }
  document.querySelectorAll(".clip").forEach((el) => {
    const c = state.clips.find((x) => x.id === Number(el.dataset.id));
    const p = el.querySelector(".speech");
    if (c && p && cue.end > c.start && cue.start < c.end) p.textContent = clipSpeech(c) || "(sem fala neste trecho)";
    if (c?.hook && cue.end > c.hook.start && cue.start < c.hook.end) renderHook(el, c);
  });
  $("transcribe-status").textContent = `Legendas prontas: ${t.cues.length} fala${t.cues.length === 1 ? "" : "s"}${correctionsNote()}. Elas entram em todos os cortes exportados.`;
  scheduleProject();
  layoutCrop(); // the "Duas pessoas" preview shows the caption
}
$("btn-folder").onclick = async () => {
  const p = await api.pickFolder();
  if (p) { state.settings.outputDir = p; $("out-path").textContent = p; savePrefs(); }
};

function updateExportButton() {
  const n = state.clips.filter((c) => c.enabled).length, btn = $("btn-export");
  if (state.busy.exporting) {
    setBusy(btn, "Exportando…");
  } else {
    setBusy(btn, null); // out of "Exportando…"; the label and whether there is anything to export follow
    btn.textContent = n ? `Exportar ${n} corte${n > 1 ? "s" : ""}` : "Exportar";
    btn.disabled = !n;
  }
}

// What "Exportar" sends (LascaExport.job).
const exportJob = (clips) => LascaExport.job(state.video.path, clips, state.settings, exportCaptions(), state.clips);

// "Exportação desatualizada" (ticket 31): a clip whose exported video no longer shows it as it is (its
// look changed: an edge, the format, a caption inside it…) loses its ✓ and its link to the file, which
// stays. Runs after every change that is saved (savePrefs, scheduleProject) and before the cards are drawn;
// the card is changed in place, so a caption being typed in it keeps its place.
function markStaleExports() {
  if (!state.video || !state.clips.some((c) => c.status === "done")) return;
  const captions = exportCaptions();
  for (const c of state.clips) {
    if (c.status !== "done" || c.exportedLook === LascaExport.look(c, state.settings, captions)) continue;
    c.status = null;
    document.querySelector(`.clip[data-id="${c.id}"]`)?.querySelectorAll(".thumb .state, .done-link").forEach((el) => el.remove());
  }
}

// Asks before an export writes over files already in the folder; Esc counts as "Cancelar" (ticket 44).
function confirmOverwrite(names) {
  const dialog = $("overwrite"), one = names.length === 1;
  $("overwrite-title").textContent = one ? "Substituir arquivo?" : "Substituir arquivos?";
  $("overwrite-text").textContent = one ? "Este arquivo já está na pasta de saída. Exportar agora grava por cima dele:"
    : `Estes ${names.length} arquivos já estão na pasta de saída. Exportar agora grava por cima deles:`;
  $("overwrite-list").replaceChildren(...names.map((name) => Object.assign(document.createElement("li"), { textContent: name })));
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true }));
}
// From the click on "Exportar" until the answer, so a second click doesn't ask or export twice.
let checkingOverwrite = false;
$("overwrite-ok").onclick = () => $("overwrite").close("ok");
$("overwrite-cancel").onclick = () => $("overwrite").close();

$("btn-export").onclick = async () => {
  const clips = state.clips.filter((c) => c.enabled);
  if (!clips.length || state.busy.exporting || checkingOverwrite) return;
  // Each clip's look as it is sent: a change made while it exports leaves that video out of date.
  const job = exportJob(clips);
  const captions = exportCaptions();
  const looks = new Map(clips.map((c) => [c.id, LascaExport.look(c, state.settings, captions)]));
  checkingOverwrite = true;
  try {
    const existing = await api.existingExports(job);
    if (existing.length && !(await confirmOverwrite(existing))) return;
  } catch (e) {
    return toast(`Não consegui conferir a pasta de saída: ${ipcMessage(e)}`, "error");
  } finally {
    checkingOverwrite = false;
  }
  state.busy.exporting = true;
  clips.forEach((c) => { c.status = null; c.error = null; });
  renderClips();
  $("btn-cancel-export").hidden = false;
  setProgress($("export-progress"), 0, "Preparando…");
  try {
    const results = await api.exportClips(job);
    let ok = 0;
    for (const r of results) {
      const c = state.clips.find((x) => x.id === r.id);
      if (!c) continue;
      if (r.ok) { c.status = "done"; c.output = r.path; c.exportedLook = looks.get(c.id); ok++; }
      else if (!isCanceled(r.error)) { c.status = "error"; c.error = r.error; }
    }
    if (ok) {
      toast(`${ok} corte${ok > 1 ? "s" : ""} exportado${ok > 1 ? "s" : ""} em ${state.settings.outputDir}`);
      api.open(state.settings.outputDir);
    } else if (results.some((r) => isCanceled(r.error))) toast("Exportação cancelada.");
    else toast("Nenhum corte foi exportado. Veja o erro em cada corte.", "error");
  } catch (e) {
    toast(`A exportação falhou: ${e.message}`, "error");
  } finally {
    state.busy.exporting = false;
    $("btn-cancel-export").hidden = true;
    $("export-progress").hidden = true;
    renderClips();
  }
};
$("btn-cancel-export").onclick = () => api.cancelExport();
api.onExportProgress((p) => {
  const overall = (p.index + p.progress) / p.total;
  const stage = p.stage ? ` · ${p.stage} ${Math.round(p.stageProgress * 100)}%` : "";
  setProgress($("export-progress"), overall, `Corte ${p.index + 1} de ${p.total}${stage || ` · ${Math.round(overall * 100)}%`}`);
});

// ---------- Tabs ----------

state.tab = "editor";
function setTab(tab) {
  state.tab = tab;
  const editor = tab === "editor";
  $("tabs").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  $("empty").hidden = !editor || !!state.video;
  $("workspace").hidden = !editor || !state.video;
  $("exportbar").hidden = !editor || !state.video;
  $("downloads").hidden = editor;
  $("btn-open").hidden = !editor;
  if (editor) requestAnimationFrame(() => { layoutCrop(); drawWave(); });
  else video.pause();
}
$("tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b) setTab(b.dataset.tab);
});

// ---------- Downloads ----------

// { id, url, status, stage, progress, meta, file, transcript: { cues, cached, saved }, error, showText }; a file
// from the computer has `local` and no url, and is only transcribed; a link sent to "Só transcrever" has
// `only` and never a file.
const downloads = [];
let dlRunning = false;
let dlNext = 1;
// The last folder "Baixar" put videos in, and the last one a link's transcript was saved to; apart, so
// saving a transcript doesn't move the next download (both remembered in the preferences). Downloads
// start in the Lasca folder, transcripts in the downloads folder, until one is chosen.
let dlFolder = "";
let txFolder = "";

const dlChoice = () => ({ model: $("dl-model").value, language: $("dl-language").value });
const dlLinks = () => $("dl-urls").value.split(/\s+/).map((u) => u.trim()).filter((u) => /^https?:\/\//i.test(u));
function rememberFolder(kind, dir) {
  if (kind === "download") dlFolder = dir;
  else txFolder = dir;
  savePrefs();
}

// One question for all the links in the box; cancelling it downloads nothing and keeps the links.
$("dl-start").onclick = async () => {
  const urls = dlLinks();
  if (!urls.length) return toast("Cole pelo menos um link que comece com http.", "error");
  // A second click (or "Só transcrever") while the window is open would queue the same links twice.
  setBusy($("dl-start"), "Escolhendo a pasta…");
  $("dl-only").disabled = true;
  const dir = await api.pickFolder({ title: "Onde salvar os vídeos baixados", startDir: dlFolder })
    .finally(() => { setBusy($("dl-start"), null); $("dl-only").disabled = false; });
  if (!dir) return;
  rememberFolder("download", dir);
  for (const url of urls) {
    downloads.unshift({
      id: dlNext++, url, status: "queued", stage: "Na fila", progress: 0,
      quality: $("dl-quality").value, transcribe: $("dl-transcribe").checked ? dlChoice() : null, outputDir: dir,
    });
  }
  $("dl-urls").value = "";
  renderDownloads();
  runQueue();
};
$("dl-only").onclick = () => {
  const urls = dlLinks();
  if (!urls.length) return toast("Cole pelo menos um link que comece com http.", "error");
  for (const url of urls) downloads.unshift({ id: dlNext++, url, only: true, status: "queued", stage: "Na fila", progress: 0, transcribe: dlChoice() });
  $("dl-urls").value = "";
  renderDownloads();
  runQueue();
};
$("dl-cancel").onclick = () => api.cancelDownload();

function showYtDlp(r) {
  const el = $("ytdlp-status");
  el.className = r.ok ? "tools ok" : "tools bad";
  el.textContent = r.ok ? `Baixador ${r.version}` : "Baixador não encontrado";
  el.title = r.ok ? "" : r.error;
}
// Only in the installed app, and only when clicked (ticket 29). Never at the same time as a download:
// the Baixador replaces its own file, so downloads added meanwhile wait in the queue.
let ytdlpUpdating = false;
$("ytdlp-update").onclick = async () => {
  const btn = $("ytdlp-update");
  if (dlRunning) return toast("Espere os downloads terminarem para atualizar o baixador.", "error");
  setBusy(btn, "Atualizando o baixador…");
  ytdlpUpdating = true;
  try {
    const r = await api.updateYtDlp();
    if (r.ok) { showYtDlp(r); toast(r.message); }
    else toast(r.error.split("\n\n")[0], "error");
    btn.title = r.ok ? r.message : r.error;
  } finally {
    ytdlpUpdating = false;
    setBusy(btn, null);
    runQueue();
  }
};

// A video or audio file from the computer, transcribed with the model and language chosen above.
function addLocalFile(file) {
  if (!file) return;
  downloads.unshift({
    id: dlNext++, local: true, file, status: "queued", stage: "Na fila", progress: 0,
    transcribe: dlChoice(), meta: { title: file.split(/[\\/]/).pop() },
  });
  renderDownloads();
  runQueue();
}
$("dl-file").onclick = async () => addLocalFile(await api.pickMedia());

async function runQueue() {
  if (dlRunning || ytdlpUpdating) return;
  dlRunning = true;
  $("dl-cancel").hidden = false;
  let item;
  while ((item = [...downloads].reverse().find((d) => d.status === "queued"))) {
    item.status = "running";
    item.stage = "Conectando";
    renderDownloads();
    try {
      if (item.local) {
        item.stage = "Abrindo";
        const res = await api.transcribeFile({ id: item.id, file: item.file, options: item.transcribe });
        Object.assign(item, { status: "done", mediaUrl: res.url, transcript: { cues: res.cues, cached: res.cached, saved: null }, showText: true });
      } else if (item.only) {
        const res = await api.transcribeLink({ id: item.id, url: item.url, options: item.transcribe });
        Object.assign(item, { status: "done", meta: res.meta ?? item.meta, transcript: { cues: res.cues, cached: res.cached, saved: null }, showText: true });
      } else {
        const res = await api.download({ id: item.id, url: item.url, outputDir: item.outputDir, quality: item.quality, transcribe: item.transcribe });
        Object.assign(item, { status: "done", file: res.file, mediaUrl: res.url, meta: res.meta ?? item.meta, transcript: res.transcript ?? null });
      }
      item.sents = item.transcript && LascaShared.sentences(item.transcript.cues);
    } catch (e) {
      const msg = ipcMessage(e);
      Object.assign(item, { status: isCanceled(msg) ? "canceled" : "error", error: msg });
    }
    renderDownloads();
  }
  dlRunning = false;
  $("dl-cancel").hidden = true;
  loadModels();
}

api.onDownloadProgress((p) => {
  const item = downloads.find((d) => d.id === p.id);
  if (!item) return;
  item.stage = p.stage;
  item.progress = p.progress;
  if (p.meta && !item.meta) { item.meta = p.meta; renderDownloads(); return; }
  const el = document.querySelector(`.dl-item[data-id="${p.id}"] .progress`);
  if (el) setProgress(el, p.progress, `${p.stage} · ${Math.round(p.progress * 100)}%`);
});

const SITE_NAMES = { Youtube: "YouTube", Instagram: "Instagram", Facebook: "Facebook", TikTok: "TikTok", Twitter: "X", Twitch: "Twitch", Vimeo: "Vimeo" };

const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const wordCount = (sents) => sents.reduce((n, s) => n + s.words.length, 0);
const fileName = (p) => p.split(/[\\/]/).pop();

function doneText(d) {
  const t = d.transcript;
  if (!t) return `Baixado · ${d.file}`;
  if (!t.cues.length) return `Baixado, mas não encontrei fala para transcrever · ${d.file}`;
  const parts = [`${d.only ? "Só transcrição" : d.local ? "Transcrito" : "Baixado e transcrito"}: ${wordCount(d.sents)} palavras em ${d.sents.length} frases`];
  if (t.cached) parts.push(d.only ? "já estava transcrito, sem baixar de novo" : "já estava transcrito, sem rodar o Whisper de novo");
  if (t.saved) parts.push(`salvo em ${[t.saved.txt, t.saved.srt, t.saved.words].map(fileName).join(", ")}`);
  else if (!d.local && !d.only) parts.push(d.file);
  return parts.join(" · ");
}

function renderDownloads() {
  const list = $("dl-list");
  const active = downloads.filter((d) => d.status === "queued" || d.status === "running").length;
  $("dl-badge").hidden = !active;
  $("dl-badge").textContent = active;
  if (!downloads.length) {
    list.innerHTML = `<li class="dl-empty">Os vídeos baixados e os arquivos transcritos aparecem aqui. Depois é só abrir no editor para fazer os cortes.</li>`;
    return;
  }
  list.innerHTML = "";
  for (const d of downloads) {
    const li = document.createElement("li");
    li.className = "dl-item";
    li.dataset.id = d.id;
    const m = d.meta ?? {};
    const site = d.local ? "Arquivo do computador" : SITE_NAMES[m.extractor_key] ?? m.extractor_key ?? "";
    const hasWords = d.sents?.length > 0;
    const statusHtml =
      d.status === "running" || d.status === "queued" ? `<div class="progress"><div class="bar"><i></i></div><span></span></div>`
      : d.status === "done" ? `<div class="status ok"></div>`
      : `<div class="status err"></div>${d.error?.includes("\n\n") ? `<details class="err-detail"${d.showDetail ? " open" : ""}><summary>ver detalhes</summary><pre></pre></details>` : ""}`;
    li.innerHTML = `
      <div class="thumb"></div>
      <div class="meta">
        <div class="title"></div>
        <div class="sub"></div>
        ${statusHtml}
      </div>
      <div class="acts">
        ${d.status === "done" && !d.local && !d.only && d.quality !== "audio" ? `<button class="primary small edit">Abrir no editor</button>` : ""}
        ${hasWords ? `<button class="ghost small text">${d.showText ? "Ocultar palavras" : "Ver palavras"}</button><button class="ghost small copy">Copiar</button><button class="ghost small save">Salvar</button>` : ""}
        ${d.status === "done" && (d.file || d.transcript?.saved) ? `<button class="ghost small reveal">Mostrar na pasta</button>` : ""}
        ${d.status === "error" || d.status === "canceled" ? `<button class="ghost small retry">Tentar de novo</button>` : ""}
        ${d.status === "running" || d.status === "queued" ? "" : `<button class="link remove">Remover da lista</button>`}
      </div>
      ${d.showText && hasWords ? `<div class="transcript words${d.mediaUrl ? "" : " still"}"></div>` : ""}`;
    if (m.thumbnail) li.querySelector(".thumb").style.backgroundImage = `url("${m.thumbnail.replace(/"/g, "%22")}")`;
    li.querySelector(".title").textContent = m.title || d.url;
    li.querySelector(".sub").textContent = [site, m.uploader, m.duration ? fmt(m.duration) : "", m.title && !d.local ? d.url : d.local ? d.file : ""].filter(Boolean).join(" · ");
    if (d.status === "running" || d.status === "queued") setProgress(li.querySelector(".progress"), d.progress, d.status === "queued" ? "Na fila" : `${d.stage} · ${Math.round(d.progress * 100)}%`);
    if (d.status === "done") li.querySelector(".status").textContent = doneText(d);
    if (d.status === "error") {
      // The message first; yt-dlp's own text (after a blank line) stays under "ver detalhes".
      const [msg, ...detail] = d.error.split(/\n\n/);
      li.querySelector(".status").textContent = msg;
      const more = li.querySelector(".err-detail");
      if (more) {
        more.querySelector("pre").textContent = detail.join("\n\n");
        // A <details> drawn open fires "toggle" later too, maybe after the list was drawn again.
        more.ontoggle = () => { if (more.isConnected) d.showDetail = more.open; };
      }
    }
    if (d.status === "canceled") li.querySelector(".status").textContent = "Cancelado";
    if (d.showText && hasWords) {
      // "tempo + palavra", a paragraph per sentence; clicking a word plays from it to the sentence's end.
      li.querySelector(".words").innerHTML = d.sents.map((s, si) => `<p class="sent">${s.words.map((w, wi) =>
        `<button class="w" data-s="${si}" data-w="${wi}"><time>${LascaShared.clock(w.a)}</time>${escHtml(w.text)}</button>`).join("")}</p>`).join("");
    }
    list.appendChild(li);
  }
  markPlaying();
}

// The word being heard, while a clicked word plays: { id, si, wi } of the item, sentence and word.
const dlAudio = $("dl-audio");
let playing = null;
function markPlaying() {
  document.querySelectorAll(".dl-item .w.on").forEach((el) => el.classList.remove("on"));
  if (playing) document.querySelector(`.dl-item[data-id="${playing.id}"] .w[data-s="${playing.si}"][data-w="${playing.wi}"]`)?.classList.add("on");
}
dlAudio.addEventListener("timeupdate", () => {
  if (!playing) return;
  const d = downloads.find((x) => x.id === playing.id);
  const s = d?.sents?.[playing.si];
  if (!s || dlAudio.currentTime >= s.b) { dlAudio.pause(); playing = null; markPlaying(); return; }
  let wi = 0;
  s.words.forEach((w, i) => { if (w.a <= dlAudio.currentTime + 0.02) wi = i; });
  if (wi !== playing.wi) { playing.wi = wi; markPlaying(); }
});
function playWord(d, si, wi) {
  if (dlAudio.src !== d.mediaUrl) dlAudio.src = d.mediaUrl;
  dlAudio.currentTime = d.sents[si].words[wi].a;
  playing = { id: d.id, si, wi };
  markPlaying();
  dlAudio.play().catch((e) => { playing = null; markPlaying(); toast(`Não consegui tocar o trecho: ${e.message}`, "error"); });
}

$("dl-list").addEventListener("click", async (e) => {
  const li = e.target.closest(".dl-item");
  if (!li) return;
  const d = downloads.find((x) => x.id === Number(li.dataset.id));
  const word = e.target.closest(".w");
  if (word) { if (d.mediaUrl) playWord(d, Number(word.dataset.s), Number(word.dataset.w)); }
  else if (e.target.closest(".edit")) {
    if (state.busy.exporting) return toast("Espere a exportação terminar.");
    await openVideo(d.file);
    if (d.transcribe && state.video?.path === d.file) {
      // The transcript is cached, so this returns at once and fills the editor's captions.
      $("opt-model").value = d.transcribe.model;
      $("opt-language").value = d.transcribe.language;
      $("btn-transcribe").click();
    }
  } else if (e.target.closest(".text")) { d.showText = !d.showText; renderDownloads(); }
  else if (e.target.closest(".copy")) { await api.copy(LascaShared.timedText(d.sents)); toast("Transcrição copiada, com o tempo de cada palavra."); }
  else if (e.target.closest(".save")) {
    // Asks where: a file from the computer starts in its own folder, a link in the last transcripts folder.
    // The files take the file's name, or the video's title ("transcrição" when yt-dlp gave none).
    const dirOf = (p) => p.replace(/[\\/][^\\/]*$/, "");
    const name = d.file ? fileName(d.file).replace(/\.[^.]+$/, "") : d.meta?.title || "";
    try {
      const saved = await api.saveTranscript({ name, startDir: d.local ? dirOf(d.file) : txFolder || dlFolder, cues: d.transcript.cues });
      if (!saved) return;
      d.transcript.saved = saved;
      if (!d.local) rememberFolder("transcript", dirOf(saved.txt));
      renderDownloads();
      toast(`Salvo em ${dirOf(saved.txt)}: ${[saved.txt, saved.srt, saved.words].map(fileName).join(", ")}.`);
    } catch (err) {
      toast(`Não consegui salvar a transcrição: ${ipcMessage(err)}`, "error");
    }
  } else if (e.target.closest(".reveal")) api.reveal(d.file ?? d.transcript.saved.txt);
  else if (e.target.closest(".retry")) { Object.assign(d, { status: "queued", progress: 0, error: null, showDetail: false }); renderDownloads(); runQueue(); }
  else if (e.target.closest(".remove")) {
    if (playing?.id === d.id) { dlAudio.pause(); playing = null; }
    downloads.splice(downloads.indexOf(d), 1);
    renderDownloads();
  }
});

// ---------- Boot ----------

function renderAll() {
  renderRegions();
  renderClips();
  drawWave();
  updatePlayhead();
  layoutCrop();
  queueFaces();
}

// ---------- Settings dialog (API key) ----------

state.ai = { hasKey: false };

function setKeyStatus(text, kind = "") {
  $("key-status").textContent = text;
  $("key-status").className = `key-status ${kind}`;
}

function renderAi(showForm = false) {
  const s = state.ai;
  $("ai-model").textContent = s.model ?? "";
  $("ai-price").textContent = s.price ?? "";
  $("ai-state").textContent = s.hasKey ? "ligada" : "desligada";
  $("ai-state").classList.toggle("on", s.hasKey);
  $("ai-dot").hidden = !s.hasKey;
  $("btn-settings").title = s.hasKey ? "Configurações · IA ligada" : "Configurações";
  setIdleLabel($("btn-analyze"), s.hasKey ? "Encontrar momentos com IA" : "Encontrar momentos");
  $("find-mode").innerHTML = s.hasKey
    ? `<b>IA ligada</b> · ${s.model}. Envia só o texto da transcrição.`
    : `<b>Análise local</b> · fala e energia do áudio, nada sai do computador. <button class="link" id="find-enable-ai">Ligar a IA</button>`;
  $("find-enable-ai")?.addEventListener("click", () => $("btn-settings").click());
  $("key-saved").hidden = !s.hasKey;
  $("key-hint").textContent = s.hint ?? "";
  const form = !s.hasKey || showForm;
  $("key-form").hidden = !form;
  $("key-replace").hidden = form;
  $("key-cancel").hidden = !(s.hasKey && showForm);
  if (form) {
    $("key-input").value = "";
    $("key-consent").checked = false;
    updateKeySave();
  }
}

function updateKeySave() {
  setEnabled($("key-save"), $("key-input").value.trim() && $("key-consent").checked);
}

async function refreshAi() {
  try { state.ai = await api.aiStatus(); } catch { state.ai = { hasKey: false }; }
  renderAi();
}

$("btn-settings").onclick = () => {
  setKeyStatus(state.ai.encryption === false ? "O armazenamento seguro do Windows não está disponível; não dá para salvar a chave." : "", "err");
  renderAi();
  $("settings").showModal();
};
$("settings-close").onclick = () => $("settings").close();
$("key-input").oninput = updateKeySave;
$("key-consent").onchange = updateKeySave;
$("key-replace").onclick = () => { setKeyStatus(""); renderAi(true); $("key-input").focus(); };
$("key-cancel").onclick = () => { setKeyStatus(""); renderAi(); };

$("key-save").onclick = async () => {
  const btn = $("key-save");
  setBusy(btn, "Testando…");
  setKeyStatus("");
  try {
    const res = await api.saveApiKey($("key-input").value);
    if (res.saved) {
      state.ai = res.status;
      renderAi();
      if (res.ok) setKeyStatus("Chave salva e funcionando. A IA está ligada.", "ok");
      else setKeyStatus(`Chave salva, mas não deu para testar agora: ${res.error}`, "warn");
    } else {
      setKeyStatus(res.error, "err");
    }
  } catch (e) {
    setKeyStatus(`Não foi possível salvar: ${e.message}`, "err");
  } finally {
    setBusy(btn, null);
    updateKeySave();
  }
};

$("key-test").onclick = async () => {
  setKeyStatus("Testando…");
  const res = await api.testApiKey();
  setKeyStatus(res.ok ? "A chave está funcionando." : res.error, res.ok ? "ok" : res.kind === "temporary" ? "warn" : "err");
};

$("key-remove").onclick = async () => {
  state.ai = await api.removeApiKey();
  renderAi();
  setKeyStatus("Chave removida. A IA está desligada e nada mais é enviado.", "ok");
};

// ---------- Preferences ----------

let prefs = {};
let prefsReady = false;
let prefsTimer;

function collectPrefs() {
  const s = state.settings;
  return {
    aspect: s.aspect, quality: s.quality, captionStyle: s.captionStyle, outputDir: s.outputDir,
    // Automatic captions belong to one video, so across restarts only "none" or a file make sense.
    captionSource: s.captionSource === "auto" ? (prefs.captionSource ?? "none") : s.captionSource,
    srtFile: s.srtFile,
    minLength: Number($("opt-min").value), maxLength: Number($("opt-max").value),
    count: Number($("opt-count").value), useScenes: $("opt-scenes").checked,
    model: $("opt-model").value, language: $("opt-language").value,
    dlFolder, txFolder, dlQuality: $("dl-quality").value,
    dlTranscribe: $("dl-transcribe").checked, dlModel: $("dl-model").value, dlLanguage: $("dl-language").value,
  };
}

function savePrefs() {
  if (!prefsReady) return;
  markStaleExports();
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(() => {
    prefs = collectPrefs();
    api.saveSettings(prefs).catch(() => { /* a failed save just means defaults next time */ });
  }, 250);
}
document.addEventListener("change", (e) => { if (e.target.matches("select, input[type=checkbox]")) savePrefs(); });

// Only applies values the controls actually offer, so an edited or outdated file can't break the UI.
function applyPrefs(p) {
  const setSelect = (id, v) => { if (v !== undefined && [...$(id).options].some((o) => o.value === String(v))) $(id).value = String(v); };
  const setSeg = (id, attr, v) => {
    const b = $(id).querySelector(`button[data-${attr}="${v}"]`);
    if (b) $(id).querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    return Boolean(b);
  };
  const s = state.settings;
  if (setSeg("aspect", "aspect", p.aspect)) s.aspect = p.aspect;
  if (setSeg("quality", "quality", p.quality)) s.quality = p.quality;
  if (setSeg("caption-style", "style", p.captionStyle)) s.captionStyle = p.captionStyle;
  if (typeof p.srtFile === "string") s.srtFile = p.srtFile;
  s.captionSource = p.captionSource === "file" && s.srtFile ? "file" : "none";
  if (typeof p.outputDir === "string" && p.outputDir) s.outputDir = p.outputDir;
  setSelect("opt-min", p.minLength);
  setSelect("opt-max", p.maxLength);
  if (Number($("opt-min").value) > Number($("opt-max").value)) { $("opt-min").value = "20"; $("opt-max").value = "90"; }
  setSelect("opt-count", p.count);
  if (typeof p.useScenes === "boolean") $("opt-scenes").checked = p.useScenes;
  setSelect("opt-language", p.language);
  if (typeof p.dlFolder === "string" && p.dlFolder) dlFolder = p.dlFolder;
  if (typeof p.txFolder === "string" && p.txFolder) txFolder = p.txFolder;
  setSelect("dl-quality", p.dlQuality);
  if (typeof p.dlTranscribe === "boolean") $("dl-transcribe").checked = p.dlTranscribe;
  setSelect("dl-language", p.dlLanguage);
}

// ---------- Boot ----------

(async () => {
  state.settings.outputDir = await api.defaultFolder();
  dlFolder = await api.downloadFolder();
  try { prefs = await api.getSettings(); } catch { prefs = {}; }
  applyPrefs(prefs);
  $("out-path").textContent = state.settings.outputDir;
  updateCaptionSource();
  await loadModels();
  prefsReady = true;
  refreshAi();
  renderDownloads();
  api.checkYtDlp().then((r) => {
    showYtDlp(r);
    $("ytdlp-update").hidden = !r.updatable;
  });
  api.about().then((a) => {
    $("about").textContent = `Lasca ${a.version} · ${a.installed ? "instalada" : "rodando pelo código"} · dados em ${a.dataDir}`;
  });
  const tools = await api.checkTools();
  state.whisper = Boolean(tools.ok && tools.whisper);
  const el = $("tools");
  if (tools.ok && !tools.whisper) { el.textContent = "FFmpeg sem legendas"; el.className = "tools warn"; el.title = `${tools.version}\n\n${tools.warning}`; toast(tools.warning, "error"); }
  else if (tools.ok) { el.textContent = "FFmpeg pronto"; el.className = "tools ok"; el.title = tools.version; }
  else { el.textContent = "FFmpeg não encontrado"; el.className = "tools bad"; el.title = tools.error; toast(tools.error, "error"); }
})();
