"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

test("Desktop / menu renders lowercase 'command' badge for direct coding agent commands without altering skill badges or command metadata", async () => {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "src", "components", "DesktopChatComposerPill.jsx"),
    "utf8",
  );
  // Exact lowercase 'command' badge for direct_command rows
  assert.match(
    src,
    /<span className="slash-skill-menu__badge slash-skill-menu__badge--direct">command<\/span>/,
  );
  // Description and skill badges remain unchanged
  assert.match(src, /<span className="slash-skill-menu__desc">\{cmd\.description\}<\/span>/);
  assert.match(src, /<span className="slash-skill-menu__badge">内置<\/span>/);
  assert.match(src, /<span className="slash-skill-menu__badge slash-skill-menu__badge--cloud">云端<\/span>/);
  assert.match(src, /slash-skill-menu__badge slash-skill-menu__badge--local/);

  // DIRECT_SUBAGENT_COMMANDS metadata (used for capsules, hints, search) remains untouched
  const modUrl = pathToFileURL(
    path.join(__dirname, "..", "src", "flops-chat-ui", "directSubagent.js"),
  ).href;
  const { DIRECT_SUBAGENT_COMMANDS } = await import(modUrl);
  assert.deepEqual(
    DIRECT_SUBAGENT_COMMANDS.map((c) => [c.command, c.label]),
    [
      ["/codex", "Codex CLI"],
      ["/cc", "Claude Code"],
      ["/cursor", "Cursor"],
      ["/agy", "Antigravity CLI"],
    ],
  );
});
