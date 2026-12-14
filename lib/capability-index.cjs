#!/usr/bin/env node
/**
 * capability-index.cjs: MCP tools and plugins, in the record shape the shared skill ranker (skill-index.cjs rankSkills) already ranks.
 *
 * Why it exists: an agent can reach for three kinds of thing (a skill, an MCP tool, a plugin) and only skills had a finder. MCP tools were
 * visible as a list of ~600 names with no descriptions, and the gateway's own selector (`mcptoon select`) is lexical and weak (2 of 5 sensible
 * answers on a first probe: it sent "decompile a binary" to claude-mem/list_corpora). This file turns three sources into ranker records so ONE
 * ranker and one command (skill-find) can answer for all three:
 *   1. the gateway manifest (`mcptoon manifest`, `manifest --format mcp`): every tool of every server it fronts, with its description. The
 *      MCP-format list carries no server name, but its order is the compact manifest's order (checked, not assumed: see buildMcpCache).
 *   2. the curated task map in the mcp-fleet-awareness skill (task -> server -> tools), written in intent language, which is what a ranker
 *      needs and what the tool descriptions lack. It is also the only tool-level source for servers the gateway does not front.
 *   3. ~/.claude/inventory.json: which servers exist, their origin (user or plugin), their status, and every plugin with its skills.
 *
 * Pure over text and JSON so it is testable without disk; the loaders and the refresh take their paths and their `run` from the caller.
 * It copies ONLY origin, status and callable from an inventory MCP entry: never command, args or env (those can carry secrets).
 * Cache: ~/.cache/capability-index/mcp-tools.json, rebuilt by `capability-refresh` (daily timer). Reading it costs a few milliseconds.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const CACHE_VERSION = 1;
const MAX_DESC = 220;
const MAX_TASK = 200;
const CARRY_DAYS = 7;

const cacheDir = (env = process.env) => env.CAPABILITY_INDEX_STATE || path.join(HOME, '.cache/capability-index');
const cachePath = (env = process.env) => path.join(cacheDir(env), 'mcp-tools.json');
const inventoryPath = (env = process.env) => env.CAPABILITY_INVENTORY || path.join(HOME, '.claude/inventory.json');
const fleetSkillPath = (env = process.env) => env.CAPABILITY_FLEET_MD || path.join(HOME, '.claude/skills/ai-agents/mcp-fleet-awareness/SKILL.md');
const notesPath = (env = process.env) => env.CAPABILITY_NOTES || path.join(HOME, '.claude/scripts/capability-notes.json');

const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

// At most n characters, cut at a word boundary, with an ellipsis.
function clip(s, n) {
  const t = clean(s);
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  const sp = cut.lastIndexOf(' ');
  return (sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.-]+$/, '') + '…';
}

// The name an agent calls: user-registered servers are mcp__<server>__<tool>, plugin-provided ones mcp__plugin_<plugin>_<server>__<tool>
// (both forms observed in this machine's deferred tool list, e.g. mcp__plugin_semgrep_guardian__status).
function toolPrefix(server, origin) {
  const o = clean(origin);
  if (!o || o === 'user') return `mcp__${server}__`;
  return `mcp__plugin_${o.split('@')[0]}_${server}__`;
}

// ─── Parsers (pure) ──────────────────────────────────────────────────────────

// `mcptoon manifest`: "  server (N): tool tool tool". Lines for servers that could not start, and the footer, do not match and are skipped.
function parseCompactManifest(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^ {2}([A-Za-z0-9._-]+) \((\d+)\): (.+)$/);
    if (!m) continue;
    const tools = m[3].trim().split(/\s+/).filter(Boolean);
    out.push({ server: m[1], declared: Number(m[2]), tools, complete: Number(m[2]) === tools.length });
  }
  return out;
}

// Servers the gateway could not start this run: "  name: cannot start — reason". They have no tool list now, which is not the same as having none.
function parseFailedServers(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^ {2}([A-Za-z0-9._-]+): cannot start\b/);
    if (m) out.push(m[1]);
  }
  return out;
}

// `mcptoon manifest --format mcp`: one JSON object with a tools array. Anything printed before it (a footer) is ignored.
function parseManifestJson(text) {
  const s = String(text || '');
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i < 0 || j < i) return [];
  try {
    const o = JSON.parse(s.slice(i, j + 1));
    return Array.isArray(o.tools) ? o.tools.map(t => ({ name: String((t && t.name) || ''), description: String((t && t.description) || '') })) : [];
  } catch { return []; }
}

// `mcptoon health`: "  \u2713 name  [stdio]  N tools  Nms  ok" per live server and "  \u2717 name  [?]  0 tools  0ms  error" (+ an indented reason line) per dead one.
// `known` is false when the output has no such line at all (the command failed or its format changed): then nothing may be claimed about any server.
// A dead server's reason is the indented "-> ..." line under it. A failure to START the process (no such file, command not found) is a fact about
// the environment the check ran in (a timer has a thinner PATH than a login shell), not about the server: those are returned as `unjudged`, never `down`.
const SPAWN_FAILURE = /No such file or directory|\[Errno 2\]|command not found|ENOENT|not found in PATH/i;
function parseHealth(text) {
  const down = [];
  const alive = [];
  const unjudged = [];
  let last = null;
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*([\u2713\u2717])\s+([A-Za-z0-9._-]+)\s+\[/);
    if (m) {
      last = m[1] === '\u2717' ? m[2] : null;
      if (m[1] === '\u2717') down.push(m[2]); else alive.push(m[2]);
      continue;
    }
    const r = line.match(/^\s+\u2192\s*(.*)$/);
    if (r && last && SPAWN_FAILURE.test(r[1])) {
      down.splice(down.lastIndexOf(last), 1);
      unjudged.push(last);
      last = null;
    }
  }
  return { down, alive, unjudged, known: down.length + alive.length + unjudged.length > 0 };
}

function splitRow(line) {
  const t = String(line).trim();
  if (!t.startsWith('|')) return null;
  return t.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
}

// The curated map in the mcp-fleet-awareness skill: "| Task | `server` | `tool` -> `tool` / `tool` | Notes |" under ### category headings.
function parseFleetMap(md) {
  const rows = [];
  let inMap = false;
  let category = '';
  for (const line of String(md || '').split('\n')) {
    if (/^## /.test(line)) { inMap = /Task\s*(→|->)\s*MCP server map|Before you hand-roll anything/i.test(line); category = ''; continue; }
    if (!inMap) continue;
    const h = line.match(/^### (.+)$/);
    if (h) { category = clean(h[1]); continue; }
    const cells = splitRow(line);
    if (!cells || cells.length < 3) continue;
    const srv = cells[1].match(/`([A-Za-z0-9._-]+)`/);
    if (!srv) continue;                                            // "SecondBrain (files)" and the like are not MCP servers
    const tools = [...cells[2].matchAll(/`([A-Za-z0-9_]+)`/g)].map(m => m[1]);
    if (!tools.length) continue;
    rows.push({ category, task: clean(cells[0].replace(/[`"“”]/g, '')), server: srv[1], tools, notes: clean((cells[3] || '').replace(/`/g, '')) });
  }
  return rows;
}

// The "## Server inventory" table at the end of the same skill: "| `server` | stdio | Capability |".
function parseServerTable(md) {
  const out = {};
  let inTable = false;
  for (const line of String(md || '').split('\n')) {
    if (/^## /.test(line)) { inTable = /^## Server inventory/i.test(line); continue; }
    if (!inTable) continue;
    const cells = splitRow(line);
    if (!cells || cells.length < 3) continue;
    const srv = cells[0].match(/^`([A-Za-z0-9._-]+)`$/);
    if (srv) out[srv[1]] = clean(cells[2]);
  }
  return out;
}

// ─── Cache builder (pure) ────────────────────────────────────────────────────

function buildMcpCache({ compact, jsonText, fleetMd, inventoryMcp, inventoryPlugins, notes, previous, health = null, now = new Date() }) {
  const servers = {};
  const ensure = (name) => servers[name] || (servers[name] = { origin: 'user', status: '', callable: true, capability: '', fronted: false, tools: {} });
  const meta = { aligned: false, incompleteServers: [], staleCurated: 0, skippedServers: [], curatedRows: 0, noted: 0, carried: [], expired: [], down: [], healthChecked: false };

  // 1. the gateway: every tool of every server it fronts. The MCP-format list has no server field, so the descriptions are attached only if
  //    its names equal the compact manifest's names in order; otherwise the names are kept and the descriptions dropped, never guessed.
  const fronted = parseCompactManifest(compact);
  const descs = parseManifestJson(jsonText);
  const flat = fronted.flatMap(s => s.tools);
  meta.aligned = descs.length > 0 && descs.length === flat.length && descs.every((d, i) => d.name === flat[i]);
  let k = 0;
  for (const s of fronted) {
    if (!s.complete) meta.incompleteServers.push(s.server);
    const e = ensure(s.server);
    e.fronted = true;
    for (const t of s.tools) { e.tools[t] = { desc: meta.aligned ? clip(descs[k].description, MAX_DESC) : '' }; k++; }
  }

  // 1b. a server the gateway could not start this run keeps the tools it had in the previous index (one slow start must not delete 229 tools),
  //     for at most CARRY_DAYS: a server that has been down for a week is gone, and the index should say so.
  const prevServers = previous && typeof previous === 'object' && previous.servers && typeof previous.servers === 'object' ? previous.servers : {};
  for (const name of parseFailedServers(compact)) {
    const old = prevServers[name];
    if (!old || !old.tools || !Object.keys(old.tools).length || (servers[name] && Object.keys(servers[name].tools).length)) continue;
    const since = Number.isFinite(Date.parse(old.carriedSince)) ? Date.parse(old.carriedSince) : now.getTime();
    if (now.getTime() - since > CARRY_DAYS * 86400000) { meta.expired.push(name); continue; }
    const e = ensure(name);
    e.fronted = !!old.fronted;
    e.carriedSince = new Date(since).toISOString();
    for (const [t, v] of Object.entries(old.tools)) e.tools[t] = { desc: clean(v && v.desc) };
    meta.carried.push({ server: name, tools: Object.keys(old.tools).length });
  }

  // 2. the inventory: origin, status, callable. Nothing else is copied (command, args and env stay out of the cache).
  for (const m of Array.isArray(inventoryMcp) ? inventoryMcp : []) {
    if (!m || typeof m.name !== 'string' || !m.name) continue;
    const e = ensure(m.name);
    e.origin = typeof m.origin === 'string' && m.origin ? m.origin : 'user';
    e.status = typeof m.status === 'string' ? m.status : '';
    e.callable = m.callable !== false;
  }

  // 2b. a server the gateway fronts but the inventory does not register for the session (parked out of user scope, for example) is not a deferred
  //     tool of a new session, yet the gateway still starts it on demand: it is flagged so a search can give the call that works (`mcptoon call`)
  //     and not a ToolSearch hint that would find nothing. Only judged when the inventory is known: an unreadable or empty list proves nothing.
  const registered = new Set((Array.isArray(inventoryMcp) ? inventoryMcp : []).filter(m => m && typeof m.name === 'string' && m.name).map(m => m.name));
  if (registered.size > 0) {
    for (const [name, s] of Object.entries(servers)) if (s.fronted && !registered.has(name)) s.gatewayOnly = true;
  }

  // 3. the curated map: intent text per tool; for a server the gateway does not front it is also the only list of tools.
  const caps = parseServerTable(fleetMd);
  for (const [name, text] of Object.entries(caps)) {
    if (servers[name]) servers[name].capability = clip(text, MAX_DESC);
    else meta.skippedServers.push(name);
  }
  for (const row of parseFleetMap(fleetMd)) {
    meta.curatedRows++;
    const e = servers[row.server];
    if (!e) { if (!meta.skippedServers.includes(row.server)) meta.skippedServers.push(row.server); continue; }
    for (const tool of row.tools) {
      if (!e.tools[tool]) {
        if (e.fronted) { meta.staleCurated++; continue; }          // the gateway lists this server's tools: a tool it lacks is a stale doc row
        e.tools[tool] = { desc: '' };
      }
      const prev = e.tools[tool].task ? e.tools[tool].task.split(' / ') : [];
      if (row.task && !prev.includes(row.task)) prev.push(row.task);
      e.tools[tool].task = clip(prev.join(' / '), MAX_TASK);
    }
  }

  // 4. notes for the servers the curated map does not cover, and the owning plugin's description (a server whose tools cannot be listed,
  //    such as a plugin server behind a sign-in, is found only through this text).
  const noteText = notes && typeof notes === 'object' && notes.servers && typeof notes.servers === 'object' ? notes.servers : {};
  const pluginDesc = new Map((Array.isArray(inventoryPlugins) ? inventoryPlugins : []).filter(p => p && typeof p.id === 'string').map(p => [p.id, clean(p.description)]));
  for (const [name, s] of Object.entries(servers)) {
    if (!s.capability && typeof noteText[name] === 'string' && clean(noteText[name])) { s.capability = clip(noteText[name], MAX_DESC); meta.noted++; }
    if (pluginDesc.get(s.origin)) s.pluginDesc = clip(pluginDesc.get(s.origin), MAX_DESC);
  }

  // 5. gateway health: a server the gateway could not reach is marked down, so a search can say so instead of recommending tools that will fail.
  //    The tool lists of a down server stay (they are real tools); without a readable health report nothing is claimed.
  if (health && health.known) {
    meta.healthChecked = true;
    for (const name of health.down) {
      if (!servers[name]) continue;
      servers[name].down = true;
      meta.down.push(name);
    }
  }

  meta.unjudged = health && Array.isArray(health.unjudged) ? health.unjudged.filter(n => servers[n]) : [];

  const sorted = {};
  for (const name of Object.keys(servers).sort()) {
    const s = servers[name];
    const tools = {};
    for (const t of Object.keys(s.tools).sort()) tools[t] = s.tools[t];
    sorted[name] = { ...s, tools };
  }
  const toolCount = Object.values(sorted).reduce((n, s) => n + Object.keys(s.tools).length, 0);
  return { version: CACHE_VERSION, generated: now.toISOString(), meta: { ...meta, servers: Object.keys(sorted).length, tools: toolCount }, servers: sorted };
}

// ─── Records for the ranker ──────────────────────────────────────────────────

function mcpRecords(cache) {
  const out = [];
  const servers = (cache && cache.servers) || {};
  for (const server of Object.keys(servers).sort()) {
    const s = servers[server];
    const prefix = toolPrefix(server, s.origin);
    const cap = clean(s.capability);
    const origin = s.origin && s.origin !== 'user' ? s.origin : null;
    if (!Object.keys(s.tools || {}).length) {
      // No listable tools (a plugin server behind a sign-in, a server that was down): one record for the server itself, so it can still be found.
      out.push({
        name: server, key: `mcp:${server}`, aliases: [],
        description: clean(`${cap} ${s.pluginDesc && s.pluginDesc !== cap ? s.pluginDesc : ''}`),
        triggers: [server, ...(cap ? [cap] : [])],
        path: '', source: 'mcp', plugin: origin, bytes: 0,
        kind: 'server', server, origin: s.origin || 'user', status: s.status || '', callable: s.callable !== false, fronted: !!s.fronted, ...(s.down ? { down: true } : {}), ...(s.gatewayOnly ? { gatewayOnly: true } : {}),
      });
      continue;
    }
    for (const tool of Object.keys(s.tools || {}).sort()) {
      const t = s.tools[tool] || {};
      const lead = [t.task, t.desc].map(clean).filter(Boolean).join('. ');
      out.push({
        name: tool, key: prefix + tool, aliases: [`${server}/${tool}`],
        description: clean(`${lead}${lead ? ' ' : ''}(MCP server ${server}${cap ? ': ' + cap : ''})`),
        triggers: [server, ...(t.task ? [t.task] : []), ...(cap ? [cap] : [])],
        path: '', source: 'mcp', plugin: origin, bytes: 0,
        kind: 'tool', server, origin: s.origin || 'user', status: s.status || '', callable: s.callable !== false, fronted: !!s.fronted, ...(s.down ? { down: true } : {}), ...(s.gatewayOnly ? { gatewayOnly: true } : {}),
      });
    }
  }
  return out;
}

function pluginRecords(plugins) {
  const out = [];
  for (const p of Array.isArray(plugins) ? plugins : []) {
    if (!p || typeof p.id !== 'string' || !p.id) continue;
    const skills = Array.isArray(p.skills) ? p.skills.map(String) : [];
    const mcps = (Array.isArray(p.mcpServers) ? p.mcpServers : []).map(m => (typeof m === 'string' ? m : (m && m.name) || '')).filter(Boolean);
    const desc = clean(`${p.description || ''}${skills.length ? ` Skills: ${skills.slice(0, 12).join(', ')}.` : ''}${mcps.length ? ` MCP servers: ${mcps.join(', ')}.` : ''}`);
    out.push({
      name: p.name || p.id.split('@')[0], key: p.id, aliases: [p.id], description: desc, triggers: [],
      path: p.path || '', source: 'plugin', plugin: p.id, bytes: 0,
      kind: 'plugin', enabled: !!p.enabled, skillCount: skills.length, skillNames: skills.slice(0, 6), mcpServers: mcps, usageCount: Number(p.usageCount) || 0, marketplace: p.marketplace || '',
    });
  }
  return out;
}

// ─── Loaders (never throw: a missing or broken cache means "no tools section", not a failed search) ──

function loadMcpRecords(env = process.env, now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(env), 'utf8'));
    if (!raw || raw.version !== CACHE_VERSION || typeof raw.servers !== 'object') return { records: [], meta: { error: 'tool index has an unknown format (run capability-refresh)' } };
    const t = Date.parse(raw.generated);
    return { records: mcpRecords(raw), meta: { generated: raw.generated, ageDays: Number.isFinite(t) ? (now - t) / 86400000 : null, servers: Object.keys(raw.servers).length } };
  } catch (e) {
    return { records: [], meta: { error: e && e.code === 'ENOENT' ? 'no tool index yet (run capability-refresh)' : `tool index unreadable: ${e && e.message}` } };
  }
}

function loadPluginRecords(env = process.env) {
  try {
    const inv = JSON.parse(fs.readFileSync(inventoryPath(env), 'utf8'));
    return { records: pluginRecords(inv.plugins), meta: { generated: inv.generated_at || null, count: Array.isArray(inv.plugins) ? inv.plugins.length : 0 } };
  } catch (e) {
    return { records: [], meta: { error: `plugin inventory unreadable: ${e && e.message}` } };
  }
}

// ─── Refresh (I/O injected) ──────────────────────────────────────────────────

// run(cmd, args) -> { status, stdout }. Writes atomically and refuses to replace a good cache with a clearly worse one (a gateway that was
// down for this run must not wipe 700 tools).
// A server that fails ONE health check may only have been slow to start (a cold npx server on a busy machine): a day-long "down" label on 229 tools
// for that would be worse than no label. So a first report that names dead servers is checked once more, and only servers dead in BOTH are kept.
// If the second report cannot be read, nothing is claimed.
function confirmedHealth(first, safe, run) {
  if (!first.known || !first.down.length) return first;     // nothing to confirm
  const second = parseHealth((safe(() => run('mcptoon', ['health']), { status: 1, stdout: '' }) || {}).stdout);
  if (!second.known) return { ...first, down: [] };
  return { ...first, down: first.down.filter(n => second.down.includes(n)) };
}

function refreshMcpCache({ run, readFile = (f) => fs.readFileSync(f, 'utf8'), env = process.env, now = new Date() }) {
  const out = cachePath(env);
  const safe = (fn, dflt) => { try { return fn(); } catch { return dflt; } };
  const r1 = safe(() => run('mcptoon', ['manifest']), { status: 1, stdout: '' });
  const r2 = safe(() => run('mcptoon', ['manifest', '--format', 'mcp']), { status: 1, stdout: '' });
  const r3 = safe(() => run('mcptoon', ['health']), { status: 1, stdout: '' });
  const inv = safe(() => JSON.parse(readFile(inventoryPath(env))), {});
  const prev = safe(() => JSON.parse(readFile(out)), null);
  const cache = buildMcpCache({
    compact: r1 && r1.stdout, jsonText: r2 && r2.stdout,
    fleetMd: safe(() => readFile(fleetSkillPath(env)), ''),
    inventoryMcp: inv.mcp, inventoryPlugins: inv.plugins,
    notes: safe(() => JSON.parse(readFile(notesPath(env))), null),
    previous: prev, health: confirmedHealth(parseHealth(r3 && r3.stdout), safe, run), now,
  });
  if (cache.meta.tools === 0) throw new Error('nothing to index: no gateway tools, no curated rows (is mcptoon on PATH?)');
  const prevTools = prev && prev.meta && Number(prev.meta.tools) || 0;
  if (prevTools >= 50 && cache.meta.tools < prevTools * 0.5) {
    throw new Error(`refusing to replace a ${prevTools}-tool index with a ${cache.meta.tools}-tool one (the gateway probably failed this run); old index kept`);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  const tmp = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 1) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, out);
  return { path: out, ...cache.meta };
}

module.exports = {
  CACHE_VERSION, cacheDir, cachePath, inventoryPath, fleetSkillPath, notesPath, clean, clip, toolPrefix,
  parseCompactManifest, parseFailedServers, parseManifestJson, parseHealth, parseFleetMap, parseServerTable,
  buildMcpCache, mcpRecords, pluginRecords, loadMcpRecords, loadPluginRecords, refreshMcpCache,
};
