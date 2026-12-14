#!/usr/bin/env node
'use strict';
// capability-refresh: rebuild the MCP tool index (~/.cache/capability-index/mcp-tools.json) that skill-find reads. Linked as
// ~/.local/bin/capability-refresh and run daily by capability-refresh.timer. All logic is in ~/.claude/scripts/lib/capability-index.cjs.
// It only READS the gateway's manifest and two local files; it writes one cache file. Exit 0 on success, 1 on failure (old index kept).
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOME = os.homedir();
let C;
try { C = require(path.join(HOME, '.claude/scripts/lib/capability-index.cjs')); } catch (e) {
  process.stderr.write(`capability-refresh: cannot load its library (${e.message})\n`);
  process.exit(1);
}
const fs = require('fs');
// A timer runs with a thinner PATH than a shell: prefer the install directory where this machine links its tools.
const resolveCmd = (cmd) => { const f = path.join(HOME, '.local/bin', cmd); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { return cmd; } };
const run = (cmd, args) => {
  const r = spawnSync(resolveCmd(cmd), args, { encoding: 'utf8', timeout: 150000, maxBuffer: 64 * 1024 * 1024, env: process.env });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout || '' };
};
try {
  const s = C.refreshMcpCache({ run });
  const warn = [];
  if (!s.aligned) warn.push('descriptions NOT attached (gateway list order did not match; names only)');
  if (s.incompleteServers.length) warn.push(`incomplete tool lists: ${s.incompleteServers.join(', ')}`);
  if (s.carried.length) warn.push(`kept the previous tools of servers the gateway could not start this run: ${s.carried.map(c => `${c.server} (${c.tools})`).join(', ')}`);
  if (s.unjudged && s.unjudged.length) warn.push(`health check could not judge ${s.unjudged.join(', ')}: the server process would not start in THIS environment (check this job's PATH); no down label was set`);
  if (s.expired.length) warn.push(`dropped servers that have been down for over a week: ${s.expired.join(', ')}`);
  if (s.staleCurated) warn.push(`${s.staleCurated} curated rows name a tool the gateway lacks (stale mcp-fleet-awareness rows)`);
  process.stdout.write(`capability-refresh: ${s.servers} servers, ${s.tools} tools indexed (${s.curatedRows} curated rows) -> ${s.path}\n`);
  for (const w of warn) process.stdout.write(`  warning: ${w}\n`);
} catch (e) {
  process.stderr.write(`capability-refresh: ${e.message}\n`);
  process.exit(1);
}
