// The clips the user rated ("Gostei" / "Não gostei", ticket 36), per episode, for the local search's
// answer key (ticket 26). Reads the saved projects and changes nothing:
//   node scripts/avaliados.js          the projects of the code and of the installed app
//   node scripts/avaliados.js <pasta>  the projects in that folder
const fs = require("node:fs");
const path = require("node:path");
const paths = require("../src/paths");
const { rated } = require("../renderer/project");
const { minutes } = require("../renderer/shared");

const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return null; // a broken project is the app's to report when the video opens
  }
};
const projects = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
  .filter((f) => f.endsWith(".json")).map((f) => read(path.join(dir, f))).filter((p) => p?.video);

const dirs = process.argv[2] ? [process.argv[2]]
  : [...new Set([path.join(paths.dataDir, "projetos"), path.join(paths.installedData, "projetos")])];
const lines = dirs.flatMap(projects).flatMap((p) => {
  const clips = rated(p);
  if (!clips.length) return [];
  // win32: the paths in a project are Windows ones, whichever way their slashes go.
  return [path.win32.basename(p.video.path), ...clips.map((c) => `  ${minutes(c.start)} – ${minutes(c.end)}  (${minutes(c.duration)})  ${c.source}  ${c.rating}${c.why ? `  ${c.why}` : ""}`)];
});
console.log(lines.join("\n") || "Nenhum corte avaliado ainda.");
