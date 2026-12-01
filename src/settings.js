// User preferences, kept as JSON inside the app folder. Not in AppData: when Lasca is started from
// the Claude desktop app, AppData writes are redirected into that app's private storage.
const fs = require("node:fs");
const path = require("node:path");

const FILE = path.join(require("./paths").dataDir, "settings.json");

// A missing or broken file means "use the defaults", never an error.
function load() {
  try {
    // Strip a BOM: Notepad and PowerShell add one when someone edits the file by hand.
    const value = JSON.parse(fs.readFileSync(FILE, "utf8").replace(/^﻿/, ""));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function save(patch) {
  const next = { ...load(), ...patch };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, FILE);
  return next;
}

module.exports = { load, save, FILE };
