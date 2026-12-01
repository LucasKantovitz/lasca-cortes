// Which processes are running, for the checks' diagnosis: who holds the test port, and which tools the
// app started are still alive after their app is gone. A yt-dlp or FFmpeg whose parent died keeps what
// it inherited (once, a `yt-dlp --version` kept the test window's DevTools port for an hour).
// Windows only; elsewhere both answers are empty.
const { spawnSync } = require("node:child_process");

const TOOLS = new Set(["yt-dlp.exe", "ffmpeg.exe", "ffprobe.exe"]);

// [{ pid, parent, name, started (ms), cmd }]
function processes() {
  if (process.platform !== "win32") return [];
  const ps = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; parent = $_.ParentProcessId; name = $_.Name; " +
    "started = if ($_.CreationDate) { [int64](($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) } else { 0 }; cmd = \"$($_.CommandLine)\" } } | ConvertTo-Json -Compress";
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  try { return [].concat(JSON.parse(r.stdout)); } catch { return []; }
}

// The process listening on the port, as netstat reports it (it may be gone: a child keeps the socket).
function listener(port) {
  if (process.platform !== "win32") return null;
  const out = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true }).stdout || "";
  const line = out.split(/\r?\n/).find((l) => new RegExp(`:${port}\\s.*LISTENING`).test(l));
  return line ? Number(line.trim().split(/\s+/).pop()) : null;
}

// yt-dlp / FFmpeg / FFprobe started at or after `since` whose parent no longer runs.
function orphanTools(since = 0, list = processes()) {
  const pids = new Set(list.map((p) => p.pid));
  return list.filter((p) => TOOLS.has(p.name.toLowerCase()) && p.started >= since && !pids.has(p.parent));
}

const describe = (p) => `${p.name} (processo ${p.pid}, aberto às ${new Date(p.started).toLocaleTimeString("pt-BR")}): ${p.cmd.slice(0, 120)}`;

// One line for an error: who holds the port, alive or not, and the orphan tools that may have inherited it.
function whoHolds(port) {
  const list = processes();
  const pid = listener(port);
  const owner = list.find((p) => p.pid === pid);
  const parts = [pid ? (owner ? `quem escuta: ${describe(owner)}` : `quem escuta: processo ${pid}, que já fechou (um filho herdou a porta)`) : "netstat não mostrou quem escuta"];
  for (const p of orphanTools(0, list)) parts.push(`órfão: ${describe(p)}`);
  return parts.join("; ");
}

function kill(pid) {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
  else try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
}

module.exports = { processes, orphanTools, whoHolds, describe, kill };
