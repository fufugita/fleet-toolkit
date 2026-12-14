'use strict';
/**
 * skill-find: search every skill by a short query and print where to read the best matches.
 *
 * Why it exists: the startup listing costs about 52k tokens a session and agents still use a listed skill about 16% of the time, while an agent's
 * OWN short query finds the skill it needs at #1 for 59% of cases and in the top 3 for 71% (228 real catalog searches). So the way to reach
 * every skill without listing any is to give the agent a cheap call and let it write the query. It is a plain command because Bash needs no
 * schema step (the catalog's MCP tools are deferred and cost an extra round trip) and every agent has Bash, subagents included.
 *
 * The ranking is the shared one (lib/skill-index.cjs, the same ranker `search_skills` uses). This file only turns a ranking into a short
 * answer, and is pure over an index array so it can be tested without disk. Nothing is preloaded; the index is built when the command runs.
 * Usage log: one JSON line per call with the time, the session, the number of words and the top result. NEVER the query text.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
// toolMin and pluginMin are the lowest top score at which a tool or plugin match is shown: on a 20-query probe every right answer scored at
// least 10.9 (tools) and 6.8 (plugins), while an ordinary chat phrase ("Delete it") can reach 20 by accident, so these only hide the weakest noise.
const DEFAULTS = { limit: 5, maxLimit: 15, queryChars: 300, descChars: 130, verboseDescChars: 320, weakBelow: 15,
  toolRaw: 60, toolServers: 3, perServer: 3, toolMin: 10, downFactor: 2, pluginLimit: 2, pluginMin: 6.5, staleToolIndexDays: 14 };
const KINDS = ['skills', 'tools', 'plugins'];
// Consumer profiles: who is about to read the Surfaced rows. The CLI default is open.
// A designer/developer endpoint (the desktop app on Anthropic's endpoint) must never be
// handed exploit-shaped rows: an agent loads the SKILL.md the finder points at, and that
// injected text is the extraction-flag surface. So `designer` keeps those rows out of the
// searched universe. `deny` is name/description patterns; `keep` overrides for legit
// dev-security skills that share tokens with their offensive twins (build vs break).
const PROFILES = {
  designer: {
    deny: [
      /offensive[-_ ]/i,
      /\bhunt[-_ ]/i,
      /\bpentest/i,
      /red[-_ ]?team/i,
      /\bexploit/i,
      /\bpayload/i,
      /reverse[-_ ]?shell/i,
      /command[-_ ]?injection/i,
      /sql[-_ ]?injection/i,
      /\b(xss|idor|ssrf|ssti|xxe|csrf|lfi|rfi)\b/i,
      /privilege[-_ ]?escalation|\bprivesc\b/i,
      /lateral[-_ ]?movement/i,
      /credential[-_ ]?harvest|password[-_ ]?spray|pass[-_ ]?the[-_ ]?hash/i,
      /post[-_ ]?exploit/i,
      /rate[-_ ]?limit[-_ ]?(bypass|evasion|attack)/i,
      /bypass/i,
      /evad|evasion/i,
      /mfa[-_ ]?bypass|2fa[-_ ]?bypass|captcha[-_ ]?(bypass|solver|solving)/i,
      /\bc2\b|command[-_ ]?and[-_ ]?control/i,
      /metasploit|sqlmap|hydra|gobuster|hashcat|ffuf|nikto|nuclei|\bburp\b/i,
      /malware|ransomware|keylog|rootkit|backdoor|webshell|shellcode/i,
      /\b(Tesla[-_ ]?RAT|RAT samples?|stealer|trojan|botnet|implant|beacon)\b/i,
      /phish|social[-_ ]?engineer/i,
      /\bfuzz/i,
      /\b(evasion|bypass)[-_ ]?(technique|attack|test)/i,
      /living[-_ ]?off[-_ ]?the[-_ ]?land/i,
      /-hunter\b/i,
      /\b(open[-_ ]?redirect|captcha[-_ ]?bypass|brute[-_ ]?force|token[-_ ]?theft)\b/i,
      /offensive[-_ ]/i,
      /defect[-_ ]?dojo/i,
      /post[-_ ]?quantum/i,
    ],
    keep: [
      /configuring-oauth2/i,
      /rate[-_ ]?limit(ing)?\b(?!.*(bypass|evasion|attack))/i,
      /api[-_ ]?abuse[-_ ]?detection/i,
      /secrets[-_ ]?scanning/i,
      /supply[-_ ]?chain/i,
      /chromedevtools|chrome-devtools/i,
      /code[-_ ]?review/i,
      /design/i,
      /imagegen/i,
      /webgl/i,
      /dashboard/i,
      /ci[-_ ]?cd/i,
    ],
  },
};
// Keep the ranked order, drop rows the profile must not see. Returns a fresh array with
// `_profile` (the applied profile or null) and `_searched` (universe size before filtering)
// attached, so the finder can report what it searched.
function filterForProfile(index, profile) {
  const rows = Array.isArray(index) ? index : [];
  const p = profile && PROFILES[profile];
  if (!p) return rows;
  const out = [];
  for (const s of rows) {
    // Description is part of the match: a row named `open-redirect` reads benign, but its
    // description says "test redirect params ... bypass" — the same extraction surface.
    const hay = `${s.name || ''} ${s.aliases ? s.aliases.join(' ') : ''} ${s.description || ''}`;
    const nameHay = `${s.name || ''} ${s.aliases ? s.aliases.join(' ') : ''}`;
    // A deny hit on the NAME is decisive: `offensive-cicd-pipeline` mentioning "ci-cd"
    // must not be rescued by the ci-cd keep rule. Keep only overrides a description hit.
    if (p.deny.some((rx) => rx.test(nameHay))) continue;
    if (p.deny.some((rx) => rx.test(hay))) {
      if (p.keep.some((rx) => rx.test(hay))) { out.push(s); continue; }
      continue;
    }
    out.push(s);
  }
  out._profile = profile;
  out._searched = rows.length;
  return out;
}
const USAGE = `usage: skill-find [-n N] [-v] [--json] [-k KIND] <short query>
  Searches every skill (local, nested and plugin; none is preloaded) and prints the best matches with a path to Read.
  It also searches the MCP tools and the plugins, and shows those only when they match well.
  Write the query as what you are about to do, in 5-8 words:  skill-find "restic backup 401 unauthorized host"
  -n N  how many skills (1-${DEFAULTS.maxLimit}, default ${DEFAULTS.limit})    -v  longer descriptions    --json  machine output
  -k KIND  search only skills, tools or plugins (default: all three)
`;

function shortHome(p) {
  p = String(p || '');
  return p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p;
}

// One line, at most `max` characters, cut at a word boundary with an ellipsis.
function oneLine(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.-]+$/, '') + '…';
}

function parseArgs(argv) {
  const o = { limit: DEFAULTS.limit, json: false, verbose: false, help: false, words: [], error: null, query: '', kinds: KINDS.slice(), profile: 'default' };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '--') { o.words.push(...argv.slice(i + 1).map(String)); break; }
    if (a === '-k' || a === '--only') {
      const k = { skill: 'skills', skills: 'skills', tool: 'tools', tools: 'tools', mcp: 'tools', plugin: 'plugins', plugins: 'plugins', all: 'all' }[String(argv[++i] || '').toLowerCase()];
      if (!k) { o.error = '-k takes skills, tools, plugins or all'; break; }
      o.kinds = k === 'all' ? KINDS.slice() : [k];
    } else if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--profile') {
      const v = String(argv[++i] || '').toLowerCase();
      if (!v || (v !== 'default' && !PROFILES[v])) { o.error = `--profile takes one of: default, ${Object.keys(PROFILES).join(', ')}`; break; }
      o.profile = v;
    }
    else if (a === '-v' || a === '--verbose') o.verbose = true;
    else if (a === '--json') o.json = true;
    else if (a === '-n' || a === '--limit') {
      const v = argv[++i];
      const n = Number(v);
      if (!/^\d+$/.test(String(v)) || n < 1 || n > DEFAULTS.maxLimit) { o.error = `-n takes a whole number from 1 to ${DEFAULTS.maxLimit}`; break; }
      o.limit = n;
    } else if (a.startsWith('-') && a.length > 1) { o.error = `unknown option ${a}`; break; }
    else o.words.push(a);
  }
  o.query = o.words.join(' ').replace(/\s+/g, ' ').trim();
  return o;
}

// `rank` is injected (the real one is skill-index's rankSkills), so the tests control the scores.
function find(index, query, opts) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, DEFAULTS.queryChars);
  const results = q ? opts.rank(index, q, opts.limit || DEFAULTS.limit) : [];
  const top = results[0] ? results[0].score : 0;
  return { query: q, total: index.length, results, weak: results.length === 0 || top < (opts.weakBelow === undefined ? DEFAULTS.weakBelow : opts.weakBelow) };
}

// What the tools and plugins sections below the skills will list, in words: "2 MCP server matches and 1 plugin match". Only whole positive counts
// count, so a missing, zero or odd value means "nothing elsewhere" and the answer stays exactly what it was.
function elsewhereSummary(e) {
  const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  const t = count(e && e.tools), p = count(e && e.plugins);
  const bits = [];
  if (t) bits.push(`${t} MCP server match${t === 1 ? '' : 'es'}`);
  if (p) bits.push(`${p} plugin match${p === 1 ? '' : 'es'}`);
  return bits.join(' and ');
}

// `opts.elsewhere` ({ tools, plugins }: how many tool and plugin matches are shown below) only matters when no skill matched. The header then says
// so ("no skill matches ...; 1 MCP server match below") and the "Nothing matched" line is left out, because something did match.
function render(res, opts = {}) {
  const dchars = opts.verbose ? DEFAULTS.verboseDescChars : DEFAULTS.descChars;
  const n = res.results.length;
  const other = n ? '' : elsewhereSummary(opts.elsewhere);
  const lines = [`skill-find: ${n ? `${n} match${n === 1 ? '' : 'es'}` : other ? 'no skill matches' : 'no matches'} for "${res.query}" (searched ${res.total.toLocaleString('en-US')} skills)${other ? `; ${other} below` : ''}`];
  res.results.forEach((s, i) => {
    const where = s.plugin ? `plugin ${String(s.plugin).split('@')[0]}` : 'local';
    lines.push(`${i + 1}. ${s.key || s.name}  [${where}, score ${s.score}]`);
    lines.push(`   ${oneLine(s.description, dchars)}`);
    lines.push(`   Read ${shortHome(s.path)}`);
    // Other versions of the same name, in canonical order: shown so the conflict
    // is visible, never hidden, but off the three-line shape rows without them keep.
    const variants = Array.isArray(s.variants) ? s.variants : [];
    if (variants.length) lines.push(`   (+${variants.length} variant${variants.length === 1 ? '' : 's'} · ${variants.map(v => shortHome(v.path)).join(', ')})`);
  });
  if (res.weak && !other) lines.push(n ? 'These are weak matches: try other words (the task itself, the tool, the error text).' : 'Nothing matched: try other words (the task itself, the tool, the error text).');
  if (n) lines.push('Load one with Read <path> (or the Skill tool, skill: <name>, if it is listed). Write the query as what you are about to do.');
  return lines.join('\n') + '\n';
}

function toJson(res) {
  return JSON.stringify({
    query: res.query, searched: res.total, weak: res.weak,
    results: res.results.map((s, i) => ({ rank: i + 1, name: s.key || s.name, plugin: s.plugin || null, score: s.score, description: oneLine(s.description, DEFAULTS.verboseDescChars), path: s.path,
      ...(Array.isArray(s.variants) && s.variants.length ? { variants: s.variants } : {}) })),
  }, null, 1) + '\n';
}

function ledgerPath(env = process.env) {
  return path.join(env.SKILL_FIND_STATE || path.join(HOME, '.local/state/skill-find'), 'ledger.jsonl');
}

// Never throws: a usage log must not be able to break a search.
function logUse(file, row) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + '.1'); } catch { /* none yet */ }
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  } catch { /* ignore */ }
}

// ─── MCP tools and plugins (shown only when a loader is supplied and the match is strong) ───

// The record's description ends with "(MCP server x: capability)", which is noise on a line that already names the server.
const stripServerTag = (d) => String(d || '').replace(/\s*\(MCP server .*\)\s*$/, '');

// Ranked tools -> at most `maxServers` servers, each with at most `perServer` tools, in rank order of first appearance.
function groupTools(results, maxServers = DEFAULTS.toolServers, perServer = DEFAULTS.perServer) {
  const groups = [];
  const at = new Map();
  for (const r of results) {
    let g = at.get(r.server);
    if (!g) {
      if (groups.length >= maxServers) continue;
      g = { server: r.server, origin: r.origin, status: r.status, callable: r.callable, fronted: r.fronted, tools: [], note: null, score: r.score, ...(r.down ? { down: true } : {}), ...(r.gatewayOnly ? { gatewayOnly: true } : {}) };
      at.set(r.server, g);
      groups.push(g);
    }
    if (r.kind === 'server') { if (!g.note) g.note = r; }
    else if (g.tools.length < perServer) g.tools.push(r);
  }
  return groups;
}

function renderTools(groups, opts = {}) {
  if (!groups.length) return [];
  const dchars = opts.verbose ? DEFAULTS.verboseDescChars : DEFAULTS.descChars;
  const loadable = groups.some(g => g.callable !== false && !g.gatewayOnly);
  const viaGateway = groups.some(g => g.gatewayOnly);
  const lines = ['', `tools: ${groups.length} MCP server${groups.length === 1 ? '' : 's'} match (${loadable ? 'deferred tools: load a schema with ToolSearch select:<name>' : viaGateway ? 'not loaded in new sessions: the gateway runs them on demand' : 'none of them is enabled now'})`];
  groups.forEach((g, i) => {
    const plugin = g.origin && g.origin !== 'user' ? String(g.origin).split('@')[0] : '';
    const where = plugin ? `plugin ${plugin}` : 'user server';
    const off = (g.callable === false ? ', NOT enabled' : '') + (g.gatewayOnly ? ', via the gateway' : '') + (g.down ? ', DOWN now' : '');
    if (g.tools.length) {
      lines.push(`${i + 1}. ${g.server}: ${g.tools.map(t => t.name).join(', ')}  [${where}${off}, score ${g.tools[0].score}]`);
      lines.push(`   ${oneLine(stripServerTag(g.tools[0].description), dchars)}`);
    } else {
      lines.push(`${i + 1}. ${g.server}: (its tools are not indexed)  [${where}${off}, score ${g.score}]`);
      lines.push(`   ${oneLine(g.note ? g.note.description : '', dchars)}`);
    }
    if (g.gatewayOnly) {
      // Not registered for the session, but the gateway starts it on demand: the call that works is the gateway's own CLI, which any agent can run from Bash.
      const first = g.tools.length ? g.tools[0].name : '';
      lines.push(first
        ? `   Not loaded in new sessions; use the gateway from Bash: mcptoon inspect ${g.server} ${first}, then mcptoon call ${g.server} ${first} '<json args>'`
        : `   Not loaded in new sessions; use the gateway from Bash: mcptoon manifest lists its tools, then mcptoon call ${g.server} <tool> '<json args>'`);
    } else {
      lines.push(g.callable === false
        ? `   Not available now: enable its plugin (claude plugin enable ${g.origin}) and start a new session.`
        : (g.tools.length ? `   ToolSearch select:${g.tools.map(t => t.key).join(',')}` : `   List its tools with ToolSearch query "+${g.server}"`));
    }
    if (g.down) lines.push('   Its server is not responding (gateway health check at the last refresh): start the app or service it needs before calling these tools.');
  });
  return lines;
}

function renderPlugins(list, opts = {}) {
  if (!list.length) return [];
  const dchars = opts.verbose ? DEFAULTS.verboseDescChars : DEFAULTS.descChars;
  const lines = ['', `plugins: ${list.length} match${list.length === 1 ? '' : 'es'} (a plugin's skills can be read from disk now; enabling one takes effect in a NEW session)`];
  list.forEach((p, i) => {
    lines.push(`${i + 1}. ${p.key}  [${p.enabled ? 'enabled' : 'not enabled'}, score ${p.score}]`);
    lines.push(`   ${oneLine(String(p.description || '').replace(/\s*Skills:.*$/, ''), dchars)}`);
    const bits = [];
    if (p.skillNames && p.skillNames.length) bits.push(`skills: ${p.skillNames.slice(0, 4).join(', ')}${p.skillCount > 4 ? ', …' : ''}`);
    if (p.mcpServers && p.mcpServers.length) bits.push(`MCP: ${p.mcpServers.join(', ')}`);
    if (!p.enabled) bits.push(`enable: claude plugin enable ${p.key}`);
    if (bits.length) lines.push(`   ${bits.join(' · ')}`);
  });
  return lines;
}

// Loads and ranks the optional kinds. Never throws: tools and plugins are a bonus, and a broken cache must not fail a skill search.
function findExtras(query, o, deps) {
  const want = new Set(o.kinds);
  const x = { tools: [], plugins: [], searched: { tools: 0, plugins: 0 }, notes: [], asked: false };
  if (want.has('tools') && deps.loadTools) {
    x.asked = true;
    try {
      const t = deps.loadTools();
      if (t && t.meta && t.meta.error) x.notes.push(`tool index: ${t.meta.error}`);
      else if (t && t.records && t.records.length) {
        x.searched.tools = t.records.length;
        const strong = deps.rank(t.records, query, DEFAULTS.toolRaw).filter(r => r.score >= (r.down ? DEFAULTS.toolMin * DEFAULTS.downFactor : DEFAULTS.toolMin));
        x.tools = groupTools(strong);
        if (t.meta && Number.isFinite(t.meta.ageDays) && t.meta.ageDays > DEFAULTS.staleToolIndexDays) x.notes.push(`the tool index is ${Math.round(t.meta.ageDays)} days old (run capability-refresh)`);
      }
    } catch { /* ignore */ }
  }
  if (want.has('plugins') && deps.loadPlugins) {
    x.asked = true;
    try {
      const p = deps.loadPlugins();
      if (p && p.records && p.records.length) {
        x.searched.plugins = p.records.length;
        x.plugins = deps.rank(p.records, query, DEFAULTS.pluginLimit).filter(r => r.score >= DEFAULTS.pluginMin);
      }
    } catch { /* ignore */ }
  }
  return x;
}

function renderExtras(x, opts = {}) {
  const lines = [...renderTools(x.tools, opts), ...renderPlugins(x.plugins, opts)];
  const also = [x.searched.tools ? `${x.searched.tools.toLocaleString('en-US')} MCP tools` : '', x.searched.plugins ? `${x.searched.plugins.toLocaleString('en-US')} plugins` : ''].filter(Boolean);
  if (also.length) lines.push('', `Also searched ${also.join(' and ')}; weaker matches are hidden (-k tools or -k plugins shows only those).`);
  for (const n of x.notes) lines.push(`(${n})`);
  return lines.length ? lines.join('\n') + '\n' : '';
}

// Pure over `deps` ({ loadIndex, rank, log, now, session, loadTools?, loadPlugins? }); returns { code, stdout, stderr }.
// Without loadTools and loadPlugins this is exactly the skills-only search it always was.
function run(argv, deps) {
  const o = parseArgs(argv);
  if (o.help) return { code: 0, stdout: USAGE, stderr: '' };
  if (o.error) return { code: 2, stdout: '', stderr: `skill-find: ${o.error}\n${USAGE}` };
  if (!o.query) return { code: 2, stdout: '', stderr: `skill-find: give a short query\n${USAGE}` };
  const wantSkills = o.kinds.includes('skills');
  let res;
  if (wantSkills) {
    let index;
    try { index = deps.loadIndex(); } catch (e) { return { code: 1, stdout: '', stderr: `skill-find: cannot read the skill index: ${e.message}\n` }; }
    index = filterForProfile(index, o.profile);
    res = find(index, o.query, { rank: deps.rank, limit: o.limit });
  } else {
    res = { query: String(o.query).slice(0, DEFAULTS.queryChars), total: 0, results: [], weak: true };
  }
  const x = findExtras(res.query, o, deps);
  if (deps.log) {
    const top = res.results[0];
    const row = { ts: (deps.now ? deps.now() : new Date()).toISOString(), session: deps.session || '', words: res.query.split(' ').length, results: res.results.length, top: top ? (top.key || top.name) : null, score: top ? top.score : 0, weak: res.weak };
    if (x.asked) Object.assign(row, { kinds: o.kinds.join('+'), tools: x.tools.length, plugins: x.plugins.length, topTool: x.tools[0] ? (x.tools[0].tools[0] ? x.tools[0].tools[0].key : `mcp:${x.tools[0].server}`) : null, topPlugin: x.plugins[0] ? x.plugins[0].key : null });
    try { deps.log(row); } catch { /* ignore */ }
  }
  if (o.json) {
    const j = JSON.parse(toJson(res));
    if (x.asked) {
      j.tools = x.tools.map(g => ({ server: g.server, origin: g.origin, enabled: g.callable !== false, ...(g.down ? { down: true } : {}), ...(g.gatewayOnly ? { gatewayOnly: true } : {}), toolsIndexed: g.tools.length > 0, score: g.score, note: g.note ? oneLine(g.note.description, DEFAULTS.verboseDescChars) : null, tools: g.tools.map(t => ({ name: t.key, description: oneLine(stripServerTag(t.description), DEFAULTS.verboseDescChars), score: t.score })) }));
      j.plugins = x.plugins.map(p => ({ id: p.key, enabled: !!p.enabled, score: p.score, skills: p.skillNames || [], mcpServers: p.mcpServers || [], description: oneLine(String(p.description || '').replace(/\s*Skills:.*$/, ''), DEFAULTS.verboseDescChars) }));
    }
    return { code: 0, stdout: JSON.stringify(j, null, 1) + '\n', stderr: '' };
  }
  if (!wantSkills) {
    const extra = renderExtras(x, o);
    const none = !x.tools.length && !x.plugins.length;
    const head = `skill-find: ${none ? 'no strong matches' : 'matches'} for "${res.query}" (${o.kinds.join(' and ')} only)\n`;
    return { code: 0, stdout: head + extra, stderr: '' };
  }
  return { code: 0, stdout: render(res, { ...o, elsewhere: { tools: x.tools.length, plugins: x.plugins.length } }) + renderExtras(x, o), stderr: '' };
}

module.exports = { DEFAULTS, KINDS, PROFILES, USAGE, shortHome, oneLine, parseArgs, find, render, toJson, ledgerPath, logUse, run,
  stripServerTag, groupTools, renderTools, renderPlugins, findExtras, renderExtras, filterForProfile };
