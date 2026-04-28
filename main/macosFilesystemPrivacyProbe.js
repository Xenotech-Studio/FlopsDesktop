const fs = require("fs");
const path = require("path");
const os = require("os");

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 仅读取前若干条目录项，避免对整个 Documents 等做「全量 readdir」。
 * @param {string} dirPath
 * @param {number} maxEntries
 */
async function peekDirLimited(dirPath, maxEntries = 48) {
  let dh;
  try {
    dh = await fs.promises.opendir(dirPath);
    let n = 0;
    for await (const _ of dh) {
      n += 1;
      if (n >= maxEntries) break;
    }
    return { ok: true, peeked: n };
  } catch (e) {
    return { ok: false, error: e?.code || e?.message || String(e) };
  } finally {
    if (dh) {
      try {
        await dh.close();
      } catch (_e) {
        /* ignore */
      }
    }
  }
}

function buildCandidatePaths() {
  const home = os.homedir();
  const set = new Set();
  const add = (p) => {
    if (typeof p !== "string" || !p.trim()) return;
    set.add(path.normalize(p));
  };

  add(home);
  for (const d of ["Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"]) {
    add(path.join(home, d));
  }
  add(path.join(home, "Library"));
  add("/tmp");

  try {
    const vols = fs.readdirSync("/Volumes");
    for (const name of vols) {
      if (!name || name.startsWith(".")) continue;
      add(path.join("/Volumes", name));
    }
  } catch (_e) {
    /* ignore */
  }

  return [...set];
}

/**
 * 对常见用户目录做 stat + 有限 opendir，以触发 macOS「文件与文件夹」等访问提示。
 * 不保证只弹一次窗；与「选文件夹 + securityScopedBookmarks」不是同一机制。
 * @param {{ delayMs?: number }} [opts]
 */
async function runDarwinProbes(opts = {}) {
  const delayMs = typeof opts.delayMs === "number" && opts.delayMs >= 0 ? opts.delayMs : 140;
  const candidates = buildCandidatePaths();
  const probes = [];

  for (const p of candidates) {
    const row = { path: p };

    try {
      await fs.promises.stat(p);
      row.statOk = true;
    } catch (e) {
      row.statError = e?.code || e?.message || String(e);
    }

    await delay(delayMs);

    const peek = await peekDirLimited(p, 48);
    if (peek.ok) {
      row.readDirPeekOk = true;
      row.readDirPeeked = peek.peeked;
    } else {
      row.readDirPeekError = peek.error;
    }

    probes.push(row);
    await delay(delayMs);
  }

  return probes;
}

async function warmupMacosFilesystemPrivacyProbes() {
  if (process.platform !== "darwin") {
    return { ok: true, skipped: true, platform: process.platform };
  }
  try {
    const probes = await runDarwinProbes();
    return {
      ok: true,
      probes,
      count: probes.length,
    };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

module.exports = { warmupMacosFilesystemPrivacyProbes, runDarwinProbes, buildCandidatePaths };
