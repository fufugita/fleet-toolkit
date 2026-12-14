'use strict';
/**
 * skill-pool: the skills the router may name on its own when the words of a prompt rank them confidently (the "match" route of
 * lib/skill-router.cjs), and the small helpers around that match. No dependencies; every file system call is injectable for the tests.
 *
 * Why a pool and not the whole index: the full index (about 1,900 skills) is 43% one vendor catalogue, and a keyword ranker over it answers
 * "Ideapad" with idea-refine and a pasted "sonar" with sonar-integrate. The pool is what we wrote or curated ourselves (own roots), minus
 *   - slash-command wrappers (their text takes $ARGUMENTS, or their description says "Usage: /..."): `resume` is "Resume hunt on:
 *     $ARGUMENTS", a bug-bounty command, not a skill for "lets resume from where we stopped";
 *   - names the table denies (single English words such as how, why, recall, correct that a prompt contains by accident);
 *   - duplicates by name (the first wins), and skills without a description (they cannot be ranked or explained).
 *
 * The plugin tier (table: plugin_skills) adds the skills of installed plugins, enabled or not, AFTER ours: their text is read from disk when a
 * match speaks, nothing is switched on. Each carries its plugin id and whether that plugin was enabled when the pool was built (the hook
 * re-reads that when it speaks: the pool is a cache). plugin_deny leaves a plugin or a skill out.
 *
 * The pool is a file (~/.cache/skill-router/pool.json, mode 600) written by `skill-router pool` and read by the hook on every prompt, so the
 * hook never has to scan 1,900 skill files. A missing or damaged file means "no pool": the match route stays quiet, nothing else changes.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
// Where our own skills live. A link under ~/.claude/skills that points into a vendor repository is judged by where it points.
const DEFAULT_ROOTS = ['~/.claude/skills', '~/.agents', '/opt/pentest-methodology', '/opt/nightshift'];
// The ranker looks at the head of what you typed; the rest of a long prompt is context, not intent.
const HEAD_CHARS = 300;

function expandHome(p) {
  return typeof p === 'string' && p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p;
}

// What you asked, without the material you pasted: a pasted log or diff contains words that happen to be the name of some skill.
// A block that is never closed (a cut-off paste) is dropped to the end of the text.
function intentOf(prompt) {
  return String(prompt == null ? '' : prompt)
    .replace(/<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content[^>]*>|$)/gi, ' ')
    .replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isOwn(skill, roots, realpath = fs.realpathSync) {
  if (!skill || skill.plugin) return false;
  let rp = skill.path || '';
  try { rp = realpath(rp); } catch { /* an unresolvable path is judged as given */ }
  return roots.some(r => rp.startsWith(r + path.sep));
}

// A slash-command wrapper: its text takes arguments, or its description documents the command line.
function isWrapper(skill, readText = (p) => fs.readFileSync(p, 'utf8')) {
  if (/(^|\s)Usage:\s*\/|^\s*Usage:/i.test(String(skill.description || ''))) return true;
  try { return /\$\{?ARGUMENTS\}?/.test(String(readText(skill.path))); } catch { return false; }
}

function buildPool(index, cfg = {}, deps = {}) {
  const roots = (Array.isArray(cfg.own_roots) && cfg.own_roots.length ? cfg.own_roots : DEFAULT_ROOTS).map(expandHome);
  const deny = new Set((Array.isArray(cfg.deny) ? cfg.deny : []).map(s => String(s).toLowerCase()));
  const realpath = deps.realpath || fs.realpathSync;
  const readText = deps.readText || ((p) => fs.readFileSync(p, 'utf8'));
  // The plugin tier. plugin_deny names a plugin (its id "name@marketplace", or just "name") or a skill, case-insensitively.
  const wantPlugins = cfg.plugin_skills === true;
  const pluginDeny = new Set((Array.isArray(cfg.plugin_deny) ? cfg.plugin_deny : []).map(s => String(s).toLowerCase()));
  // The tool tier: MCP tools from the capability index (rebuilt daily). Off unless the table asks, because 800-odd tools make every ranking wider.
  const wantTools = cfg.tools === true;
  const seen = new Set();
  const pool = [];
  const skipped = { notOwn: 0, wrapper: 0, denied: 0, dup: 0, noDescription: 0 };
  if (wantPlugins) skipped.pluginDenied = 0;
  if (wantTools) skipped.tools = 0;
  const plugins = [];
  for (const s of Array.isArray(index) ? index : []) {
    if (!isOwn(s, roots, realpath)) {
      if (wantPlugins && s && s.plugin) plugins.push(s); else skipped.notOwn++;
      continue;
    }
    const key = String(s.name || '').toLowerCase();
    if (deny.has(key)) { skipped.denied++; continue; }
    if (seen.has(key)) { skipped.dup++; continue; }
    if (!String(s.description || '').trim()) { skipped.noDescription++; continue; }
    if (isWrapper(s, readText)) { skipped.wrapper++; continue; }
    seen.add(key);
    pool.push({ name: s.name, key: s.key, aliases: s.aliases || [], description: s.description, triggers: s.triggers || [], path: s.path, source: s.source, plugin: null, bytes: s.bytes });
  }
  // Plugin skills come after ours. Ours win on a name; between plugins the key ("plugin:skill") decides, so two plugins may both ship "review".
  const seenKeys = new Set();
  for (const s of plugins) {
    const id = String(s.plugin).toLowerCase();
    const short = id.split('@')[0];
    const name = String(s.name || '').toLowerCase();
    if (pluginDeny.has(id) || pluginDeny.has(short) || pluginDeny.has(name)) { skipped.pluginDenied++; continue; }
    if (deny.has(name)) { skipped.denied++; continue; }
    const key = String(s.key || `${short}:${name}`);
    if (seen.has(name) || seenKeys.has(key.toLowerCase())) { skipped.dup++; continue; }
    if (!String(s.description || '').trim()) { skipped.noDescription++; continue; }
    if (isWrapper(s, readText)) { skipped.wrapper++; continue; }
    seenKeys.add(key.toLowerCase());
    pool.push({ name: s.name, key, aliases: s.aliases || [], description: s.description, triggers: s.triggers || [], path: s.path, source: s.source, plugin: s.plugin, bytes: s.bytes,
      pluginOn: typeof deps.pluginEnabled === 'function' ? deps.pluginEnabled(s.plugin) === true : null });
  }
  // The tool tier comes last. A tool has no file and no wrapper question: what ranks it is its description. Its key names the server, so two servers may
  // each ship a "search", and a tool never takes a name a skill already holds. `toolIndex` yields records in the capability index's own shape
  // (server records carry their tools nested; the loader flattens them to one record per tool), or the nested form the tests use.
  if (wantTools) {
    let toolIndex = [];
    try { toolIndex = typeof deps.toolIndex === 'function' ? deps.toolIndex() : []; } catch { toolIndex = []; }
    const take = (name, desc, key, server) => {
      const toolName = String(name || '').trim();
      const d = String(desc || '').trim();
      if (!toolName || !d) { skipped.noDescription++; return; }
      if (seen.has(toolName.toLowerCase())) { skipped.tools++; return; }
      pool.push({ name: toolName, key: String(key || `${server || 'tool'}__${toolName}`), aliases: [], description: d, triggers: [], path: '', source: 'mcp',
        plugin: null, kind: 'tool', server: String(server || ''), bytes: d.length });
    };
    for (const r of Array.isArray(toolIndex) ? toolIndex : []) {
      if (!r || typeof r !== 'object') continue;
      const ok = !(String(r.status || '').toUpperCase() === 'DOWN' || r.callable === false || r.gatewayOnly === true || (r.down === true));
      if (r.tools && typeof r.tools === 'object') {            // nested: one record per server
        for (const [name, t] of Object.entries(r.tools)) {
          if (!t || typeof t !== 'object') continue;
          if (!ok || t.callable === false || t.gatewayOnly === true || String(t.status || '').toUpperCase() === 'DOWN') { skipped.tools++; continue; }
          const srv = r.key || r.server || '';
          take(name, t.desc || t.description, `mcp__${srv}__${name}`, srv);
        }
        continue;
      }
      if (r.kind !== 'tool') continue;                          // a server record with no tool list says nothing rankable
      if (!ok) { skipped.tools++; continue; }
      take(r.name, r.description, r.key, r.server || String(r.key || '').replace(/^mcp__?/, '').split('__')[0]);
    }
  }
  return { pool, skipped };
}

function writePool(file, pool, meta = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ generated: new Date().toISOString(), ...meta, pool }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadPool(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return o && Array.isArray(o.pool) ? o : null;
  } catch { return null; }
}

// `rank` is skill-index's rankSkills (injected so the tests control the scores). Returns records with a numeric `score`, best first.
// Our skills and the skills of plugins are ranked as TWO pools, ours first: the ranker weighs a word by how rare it is in the pool, so ranking
// them together would change how OUR skills score, and what they fire on, as soon as the plugin tier is switched on. Measured on the
// prompts of 47 days: with one pool, 5 of 55 matches of ours changed skill, 8 vanished and 12 appeared.
function rankPool(pool, intent, k, rank) {
  const q = String(intent || '').trim();
  if (!Array.isArray(pool) || !pool.length || !q) return [];
  const head = q.slice(0, HEAD_CHARS);
  const plug = pool.filter(s => s && s.plugin);
  if (!plug.length) return rank(pool, head, k) || [];
  const own = pool.filter(s => !(s && s.plugin));
  return [...(own.length ? rank(own, head, k) || [] : []), ...(rank(plug, head, k) || [])];
}

// Which plugins are enabled, from settings files given lowest first (user, project, project-local): a later file wins. Only true and false
// count; an unreadable file, bad JSON or an odd shape is skipped, never an error. A plugin that no file mentions is not enabled.
function readEnabledPlugins(files, readText = (f) => fs.readFileSync(f, 'utf8')) {
  const out = {};
  for (const f of Array.isArray(files) ? files : []) {
    let o;
    try { o = JSON.parse(readText(f)); } catch { continue; }
    const ep = o && typeof o === 'object' ? o.enabledPlugins : null;
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) continue;
    for (const [k, v] of Object.entries(ep)) if (typeof v === 'boolean') out[k] = v;      // (assigning a boolean to "__proto__" changes nothing)
  }
  return out;
}

// The pool is a cache built earlier, so whether a plugin is enabled is read again when a match is about to speak.
function refreshPluginState(ranked, files, readText) {
  if (!Array.isArray(ranked) || !ranked.some(c => c && c.plugin)) return ranked;
  const on = readEnabledPlugins(files, readText);
  return ranked.map(c => (c && c.plugin ? { ...c, pluginOn: on[c.plugin] === true } : c));
}

module.exports = { DEFAULT_ROOTS, HEAD_CHARS, expandHome, intentOf, isOwn, isWrapper, buildPool, writePool, loadPool, rankPool, readEnabledPlugins, refreshPluginState };
