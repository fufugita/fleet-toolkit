#!/usr/bin/env node
/**
 * skill-index.cjs — the one skill index for this box.
 *
 * Walks both skill roots into a single in-memory index, parses SKILL.md
 * frontmatter, and serves search + exact-name lookup. Shared by:
 *   - hooks/plugin-catalog-mcp.js   (search_skills / load_skill tools)
 *   - scripts/gen-inventory.js      (the generated inventory.json)
 *
 * Extracted verbatim from plugin-catalog-mcp.js so the two consumers cannot
 * drift apart. CommonJS, no dependencies.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
// Optional root support stays inline so standalone skill-find copies remain compatible.
const { augmentSkillIndex, catalogMetadata, skillCatalogStatus, catalogReadOnly } = (() => {

// Optional discovery declarations. This module never writes configuration or
// activates a plugin; readable source is not native enablement/runtime proof.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const CONFIG = path.join(os.homedir(), '.config', 'ai-fleet', 'skill-roots.json');
const CLIENTS = ['gpt', 'claude', 'omp', 'hermes'];
const POLICIES = ['role-bundle', 'on-demand', 'not-default'];
let cached = null;
let status = { configured: false };
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const unique = values => [...new Set(values)];

function readConfig() {
  let raw;
  try { raw = fs.readFileSync(CONFIG, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('Invalid skill-roots.json JSON'); }
  if (!data || data.schema !== 1 || !Array.isArray(data.roots)) throw new Error('Invalid skill-roots.json schema');
  if (data.read_only !== undefined && typeof data.read_only !== 'boolean') throw new Error('read_only must be boolean');
  const clients = value => {
    if (!Array.isArray(value) || value.some(c => !CLIENTS.includes(c))) throw new Error('Invalid catalog declared clients');
    return unique(value);
  };
  const ids = new Set(['claude-local', 'claude-plugin']);
  const roots = data.roots.map(root => {
    if (!root || !/^[a-z][a-z0-9._-]*$/.test(root.id || '') || ids.has(root.id)) throw new Error('Duplicate or invalid skill root id');
    ids.add(root.id);
    let source = root.path;
    if (typeof source !== 'string') throw new Error('Skill root path is required');
    if (source.startsWith('~/')) source = path.join(os.homedir(), source.slice(2));
    if (!path.isAbsolute(source) || source.split(path.sep).includes('..')) throw new Error('Skill root must be absolute or home-relative');
    const depth = root.max_depth === undefined ? 8 : root.max_depth;
    if (!Number.isInteger(depth) || depth < 0 || depth > 16) throw new Error('Invalid skill root depth');
    const layout = root.layout || 'skill-tree';
    if (!['skill-tree', 'codex-plugin-cache'].includes(layout)) throw new Error('Invalid skill root layout');
    const directoryLimit = root.max_directories === undefined ? 10000 : root.max_directories;
    if (!Number.isInteger(directoryLimit) || directoryLimit < 1 || directoryLimit > 100000) throw new Error('Invalid skill directory limit');
    const hidden = root.include_hidden || [];
    if (!Array.isArray(hidden) || hidden.some(n => typeof n !== 'string' || !n.startsWith('.') || n === '..' || n === '.git' || n.includes('/'))) throw new Error('Invalid hidden skill directories');
    const exclusions = root.exclude_subtrees || [];
    if (!Array.isArray(exclusions) || exclusions.some(item => !item || typeof item.path !== 'string' || !item.path
      || path.isAbsolute(item.path) || item.path.split('/').some(part => !part || part === '.' || part === '..')
      || typeof item.reason !== 'string' || !item.reason.trim())) throw new Error('Invalid excluded skill resource subtree');
    const policy = root.default_policy || 'on-demand';
    if (!POLICIES.includes(policy)) throw new Error('Invalid skill default policy');
    const owner = root.primary_owner || 'unassigned';
    if (![...CLIENTS, 'shared', 'unassigned'].includes(owner)) throw new Error('Invalid primary owner');
    const sourceState = root.source_state || 'present';
    if (!['present', 'archived', 'packaging'].includes(sourceState)) throw new Error('Invalid skill source state');
    return { id: root.id, path: path.normalize(source), clients: clients(root.clients || []),
      max_depth: depth, max_directories: directoryLimit, layout, include_hidden: hidden, default_policy: policy, primary_owner: owner,
      source_state: sourceState, exclude_subtrees: exclusions.map(item => ({ path: item.path, reason: item.reason })) };
  });
  return { roots, legacy_clients: clients(data.legacy_clients || ['claude']),
    read_only: data.read_only === true, fingerprint: sha(raw) };
}

function catalogReadOnly() {
  if (process.env.PLUGIN_CATALOG_READ_ONLY === '1') return true;
  try { return readConfig()?.read_only === true; }
  catch { return true; } // A malformed declaration must never enable mutations.
}

function registration(namespace, root, file, clients, owner = 'unassigned', policy = 'on-demand', sourceState = 'present') {
  const relative = path.relative(root, file).split(path.sep).join('/');
  return { catalog_id: `skill::${namespace}::${encodeURIComponent(relative)}`, namespace,
    root, path: file, relative_path: relative, declared_clients: clients,
    primary_owner: owner, default_policy: policy, source_state: sourceState, declaration_source: CONFIG };
}

function scanRoot(root, visit, report) {
  let directories = 0;
  let limited = false;
  function excluded(dir) {
    const match = root.exclude_subtrees.find(item => path.resolve(root.path, item.path) === dir);
    if (!match) return false;
    report.exclusions.push({ path: dir, reason: match.reason });
    return true;
  }
  function readDirectory(dir) {
    if (++directories > root.max_directories) {
      if (!limited) report.warnings.push({ path: dir, code: 'directory-limit' });
      limited = true; return [];
    }
    return fs.readdirSync(dir, { withFileTypes: true });
  }
  function walk(dir, depth, ancestors) {
    if (limited || excluded(dir)) return;
    let real;
    try { real = fs.realpathSync(dir); }
    catch (error) { report.warnings.push({ path: dir, code: error.code || 'unreadable-root' }); return; }
    if (ancestors.has(real)) { report.warnings.push({ path: dir, code: 'symlink-cycle' }); return; }
    let entries;
    try { entries = readDirectory(dir); }
    catch (error) { report.warnings.push({ path: dir, code: error.code || 'unreadable-directory' }); return; }
    const file = path.join(dir, 'SKILL.md');
    if (entries.some(e => e.name === 'SKILL.md')) visit(file, dir);
    const next = new Set(ancestors); next.add(real);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || (entry.name.startsWith('.') && !root.include_hidden.includes(entry.name))) continue;
      const child = path.join(dir, entry.name);
      let isDir;
      try { isDir = entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(child).isDirectory()); }
      catch (error) { report.warnings.push({ path: child, code: error.code || 'unreadable-link' }); continue; }
      if (!isDir) continue;
      if (excluded(child)) continue;
      if (depth >= root.max_depth) { report.warnings.push({ path: child, code: 'depth-limit' }); continue; }
      walk(child, depth + 1, next);
    }
  }
  function packages(dir, depth, ancestors) {
    if (limited || excluded(dir)) return;
    let real, entries;
    try { real = fs.realpathSync(dir); entries = readDirectory(dir); }
    catch (error) { report.warnings.push({ path: dir, code: error.code || 'unreadable-cache' }); return; }
    if (ancestors.has(real)) { report.warnings.push({ path: dir, code: 'symlink-cycle' }); return; }
    const next = new Set(ancestors); next.add(real);
    if (depth === 3) {
      for (const relative of ['skills', '.codex-plugin/migrated-command-skills']) {
        const source = path.join(dir, relative);
        try { if (fs.statSync(source).isDirectory()) walk(source, 0, next); }
        catch (error) { if (error.code !== 'ENOENT') report.warnings.push({ path: source, code: error.code || 'unreadable-skill-root' }); }
      }
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || limited) continue;
      const child = path.join(dir, entry.name);
      try { if (entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(child).isDirectory())) packages(child, depth + 1, next); }
      catch (error) { report.warnings.push({ path: child, code: error.code || 'unreadable-link' }); }
    }
  }
  if (root.layout === 'codex-plugin-cache') packages(root.path, 0, new Set());
  else walk(root.path, 0, new Set());
  report.visited_directories = Math.min(directories, root.max_directories);
}

function augmentSkillIndex(legacy, parseFrontmatter) {
  const config = readConfig();
  if (!config) { status = { configured: false }; return legacy; }
  if (cached && cached.legacy === legacy && cached.fingerprint === config.fingerprint && Date.now() - cached.time < 60000) {
    status = cached.status; return cached.skills;
  }
  const skills = [];
  const physical = new Map();
  const byContent = new Map(); // "name\0sha(text)" -> row; collapses byte-identical copies across trees
  const reports = [];
  let pluginRegistry = {};
  try { pluginRegistry = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude/plugins/installed_plugins.json'), 'utf8')).plugins || {}; }
  catch { /* Legacy discovery already determines the retained plugin rows. */ }
  function attach(skill, file, reg, text) {
    const real = fs.realpathSync(file);
    const existing = physical.get(real);
    if (existing) {
      if (!existing.registrations.some(r => r.catalog_id === reg.catalog_id)) existing.registrations.push(reg);
      existing.aliases = unique([...existing.aliases, ...skill.aliases]);
      return existing;
    }
    // A separate-file copy of the same SKILL.md (same name, same bytes) is
    // the same skill: fold it into the existing row instead of a new one.
    // Same name with different bytes is a different version — left as its own row.
    const contentKey = skill.name + '\0' + sha(text);
    const twin = byContent.get(contentKey);
    if (twin) {
      if (!twin.registrations.some(r => r.catalog_id === reg.catalog_id)) twin.registrations.push(reg);
      twin.aliases = unique([...twin.aliases, ...skill.aliases]);
      if (!twin.duplicate_paths.includes(file)) twin.duplicate_paths.push(file);
      physical.set(real, twin); return twin;
    }
    const row = { ...skill, aliases: [...skill.aliases], catalog_id: reg.catalog_id,
      asset_id: `path-sha256:${sha(real)}`, content_sha256: sha(text), registrations: [reg],
      duplicate_paths: [file], variant_count: 1,
      availability: { installed: true, installed_evidence: 'readable-SKILL.md', discoverable: true,
        enabled: 'UNKNOWN', reachable: 'UNKNOWN', exercised: 'UNKNOWN' } };
    Object.defineProperty(row, 'resolvedPath', { value: real });
    physical.set(real, row); byContent.set(contentKey, row); skills.push(row); return row;
  }
  for (const original of legacy) {
    let localRoot = path.join(os.homedir(), '.claude', 'skills');
    const namespace = original.source === 'plugin' ? 'claude-plugin' : 'claude-local';
    if (original.plugin) {
      const records = Array.isArray(pluginRegistry[original.plugin]) ? pluginRegistry[original.plugin] : [];
      const record = records.find(r => typeof r.installPath === 'string' && original.path.startsWith(path.join(r.installPath, 'skills') + path.sep));
      localRoot = record ? path.join(record.installPath, 'skills') : path.dirname(original.path);
    }
    const reg = registration(namespace, localRoot, original.path, config.legacy_clients);
    // A plugin registration must include its identity even when two packages use the same path shape.
    if (original.plugin) reg.catalog_id = `skill::claude-plugin::${encodeURIComponent(original.plugin + '/' + reg.relative_path)}`;
    attach(original, original.path, reg, fs.readFileSync(original.path, 'utf8'));
  }
  for (const root of config.roots) {
    const report = { id: root.id, path: root.path, layout: root.layout, max_depth: root.max_depth,
      max_directories: root.max_directories, discovered_registrations: 0, exclusions: [], warnings: [] };
    scanRoot(root, (file, dir) => {
      try {
        const text = fs.readFileSync(file, 'utf8');
        const fm = parseFrontmatter(text);
        const relative = path.relative(root.path, dir).split(path.sep).join('/');
        const name = fm.name || path.basename(dir);
        const skill = { name, key: name, aliases: unique([name, path.basename(dir), relative, relative.replaceAll('/', ':')].filter(Boolean)),
          description: fm.description || '', triggers: fm.triggers || [], path: file, source: 'native', plugin: null, bytes: text.length };
        attach(skill, file, registration(root.id, root.path, file, root.clients, root.primary_owner, root.default_policy, root.source_state), text);
        report.discovered_registrations++;
      } catch (error) { report.warnings.push({ path: file, code: error.code || 'unreadable-skill' }); }
    }, report);
    reports.push(report);
  }
  // Rows left sharing a name have different bytes: each is one variant.
  const variants = new Map();
  for (const row of skills) variants.set(row.name, (variants.get(row.name) || 0) + 1);
  for (const row of skills) row.variant_count = variants.get(row.name);
  // Unique-path count per row, used only to break canonical-order ties. Counted
  // once here so the ranker stays pure and needs no disk access.
  for (const row of skills) row.distinct_paths = new Set(row.registrations.map(r => r.path)).size;
  skills.sort((a, b) => a.name.localeCompare(b.name));
  status = { configured: true, config: CONFIG, config_sha256: config.fingerprint, read_only: catalogReadOnly(), declared_read_only: config.read_only,
    legacy_assets: legacy.length, unique_assets: skills.length, roots: reports,
    complete_declared_scope: reports.every(r => r.warnings.length === 0),
    declaration_semantics: 'intended-consumer-scope; not native enablement, compatibility or execution proof' };
  cached = { legacy, fingerprint: config.fingerprint, time: Date.now(), skills, status };
  return skills;
}

function catalogMetadata(skill, client, compact = false) {
  if (client !== undefined && !CLIENTS.includes(client)) throw new Error('Unknown catalog client');
  if (!skill.catalog_id) return client === undefined ? {} : { client, declared_for_client: 'UNKNOWN' };
  const result = { catalog_id: skill.catalog_id, asset_id: skill.asset_id, content_sha256: skill.content_sha256,
    registrations: compact ? skill.registrations.map(r => ({ catalog_id: r.catalog_id, namespace: r.namespace,
      declared_clients: r.declared_clients, source_state: r.source_state })) : skill.registrations, availability: skill.availability };
  if (client !== undefined) {
    result.client = client;
    result.declared_for_client = skill.registrations.some(r => r.declared_clients.includes(client));
    result.client_policies = skill.registrations.filter(r => r.declared_clients.includes(client)).map(r => ({ namespace: r.namespace,
      primary_owner: r.primary_owner, default_policy: r.default_policy }));
    result.client_compatibility = 'UNVERIFIED';
  }
  return result;
}

function skillCatalogStatus() { return status; }
return { augmentSkillIndex, catalogMetadata, skillCatalogStatus, catalogReadOnly };

})();

const HOME = os.homedir();
const INSTALLED_PLUGINS = path.join(HOME, '.claude', 'plugins', 'installed_plugins.json');

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

// ─── Skill index (local + plugin, built on demand, cached 60s) ──────────────
//
// Two roots feed one index:
//   ~/.claude/skills/<...>/SKILL.md            — local, nested packs included
//   <plugin installPath>/skills/<...>/SKILL.md — plugin-bundled
//
// Nested skills (a pack directory holding sub-skills) are keyed by their path
// relative to the root, matching how [CC] lists them. Symlinked skill dirs are
// followed, so a skill linked in from elsewhere indexes like a real one — the
// reason a plain `find` undercounts this tree.

const LOCAL_SKILLS = path.join(HOME, '.claude', 'skills');
const MAX_SKILL_DEPTH = 4;

let _skillIndex = null;
let _skillIndexTime = 0;

// Pull name/description/triggers from a SKILL.md frontmatter block. Deliberately
// a shallow parse: no YAML dependency, and a malformed block degrades to "no
// description" rather than throwing and losing the whole index.
//
// The closing fence is matched with optional leading whitespace because real
// skills in this tree indent it (`  ---`); requiring it flush left silently
// dropped those files to a directory-name fallback.
function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n[ \t]*---/.exec(text);
  if (!m) return { name: '', description: '', triggers: [] };
  const fm = m[1];

  const pick = (key) => {
    const re = new RegExp('^' + key + ':[ \\t]*(.+?)(?=\\n[A-Za-z_-]+:|$)', 'm');
    const hit = re.exec(fm);
    if (!hit) return '';
    return hit[1].trim().replace(/^["']|["']$/g, '').replace(/\s+/g, ' ');
  };

  const triggers = [];
  const block = /^triggers:[ \t]*\r?\n((?:[ \t]*-[ \t]*.+\r?\n?)+)/m.exec(fm);
  if (block) {
    for (const line of block[1].split(/\r?\n/)) {
      const t = line.replace(/^[ \t]*-[ \t]*/, '').trim().replace(/^["']|["']$/g, '');
      if (t) triggers.push(t);
    }
  }

  // Descriptions are display/search text, so both YAML block styles flatten to
  // the same whitespace-normalized string as existing scalar descriptions.
  // Leave name/triggers and quoted/plain descriptions on their legacy paths.
  let description = pick('description');
  const header = /^description:[ \t]*[>|]((?:[1-9][+-]?|[+-][1-9]?)?)[ \t]*(?:#[^\r\n]*)?\r?$/m.exec(fm);
  if (header) {
    const explicitIndent = /[1-9]/.exec(header[1]);
    let indent = explicitIndent ? Number(explicitIndent[0]) : null;
    const lines = fm.slice(header.index + header[0].length).replace(/^\r?\n/, '').split(/\r?\n/);
    const body = [];
    for (const line of lines) {
      if (!line.trim()) { body.push(''); continue; }
      const spaces = /^ */.exec(line)[0].length;
      if (spaces === 0) break; // The next top-level key/comment is not scalar text.
      if (indent === null) indent = spaces;
      if (spaces < indent) {
        if (line.slice(spaces).startsWith('#')) break; // Dedented YAML comment ends the block.
        body.length = 0; break; // Malformed indentation.
      }
      body.push(line.slice(indent));
    }
    description = body.join(' ').replace(/\s+/g, ' ').trim();
  }

  return { name: pick('name'), description, triggers };
}

// Collect every SKILL.md under `root`, bounded depth, skipping noise dirs.
function walkSkillRoot(root, depth = 0, out = []) {
  if (depth > MAX_SKILL_DEPTH) return out;

  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }

  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const full = path.join(root, e.name);

    // Dirent.isDirectory() is false for a symlink, so stat through the link —
    // otherwise every symlinked skill directory is silently skipped.
    let dir = e.isDirectory();
    if (!dir && e.isSymbolicLink()) dir = isDir(full);
    if (!dir) continue;

    const skillMd = path.join(full, 'SKILL.md');
    if (fs.existsSync(skillMd)) out.push({ dir: full, file: skillMd });
    // Keep descending: a pack directory can hold its own SKILL.md AND sub-skills.
    walkSkillRoot(full, depth + 1, out);
  }
  return out;
}

function buildLegacySkillIndex() {
  const now = Date.now();
  if (_skillIndex && (now - _skillIndexTime) < 60000) return _skillIndex;

  const skills = [];
  const seen = new Set();

  const add = (file, dir, source, pluginId, fallbackName) => {
    let real;
    try { real = fs.realpathSync(file); } catch { /* retain the logical registration */ }
    const identity = real || file;
    if (seen.has(identity)) return; // same file reachable by two paths — keep the first
    seen.add(identity);

    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return; }

    const fm = parseFrontmatter(text);
    const dirName = path.basename(dir);
    const name = fm.name || fallbackName || dirName;
    const shortPlugin = pluginId ? pluginId.split('@')[0] : null;

    // Every name a caller might reasonably use. Nested skills are listed by [CC]
    // as "<dir>:<name>", frontmatter sometimes disagrees with the directory, and
    // a malformed block falls back to the directory name — so all of these are
    // accepted rather than forcing the caller to guess which one won.
    const aliases = new Set([name, dirName]);
    if (fallbackName) {
      aliases.add(fallbackName);
      aliases.add(fallbackName.split('/').join(':')); // nested: "parent:child"
      aliases.add(fallbackName.split('/').pop());     // leaf
    }
    if (shortPlugin) {
      aliases.add(`${shortPlugin}:${name}`);
      aliases.add(`${shortPlugin}:${dirName}`);
    }

    const skill = {
      name,
      key: shortPlugin ? `${shortPlugin}:${name}` : name, // plugin skills are "plugin:skill" to [CC]
      aliases: [...aliases].filter(Boolean),
      description: fm.description || '',
      triggers: fm.triggers || [],
      path: file,
      source,
      plugin: pluginId || null,
      bytes: text.length,
    };
    // Reuse the physical file identity without exporting additional local paths.
    Object.defineProperty(skill, 'resolvedPath', { value: real });
    skills.push(skill);
  };

  for (const hit of walkSkillRoot(LOCAL_SKILLS)) {
    add(hit.file, hit.dir, 'local', null, path.relative(LOCAL_SKILLS, hit.dir).split(path.sep).join('/'));
  }

  const registry = readJsonSafe(INSTALLED_PLUGINS);
  if (registry && registry.plugins && typeof registry.plugins === 'object') {
    for (const [pluginId, records] of Object.entries(registry.plugins)) {
      const usable = (Array.isArray(records) ? records : [])
        .filter(r => r && typeof r.installPath === 'string' && isDir(r.installPath));
      if (usable.length === 0) continue;

      const skillsDir = path.join(usable[0].installPath, 'skills');
      if (!isDir(skillsDir)) continue;

      for (const hit of walkSkillRoot(skillsDir)) {
        add(hit.file, hit.dir, 'plugin', pluginId, path.relative(skillsDir, hit.dir).split(path.sep).join('/'));
      }
    }
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  _skillIndex = skills;
  _skillIndexTime = now;
  return skills;
}

function buildSkillIndex() {
  return augmentSkillIndex(buildLegacySkillIndex(), parseFrontmatter);
}

// ─── Canonical variant (rank, never delete) ─────────────────────────────────
//
// One name can hold several rows: copies whose bytes differ, each filed as its
// own version. Ranking them as separate hits spends the result slots on the same
// skill, so the ranker collapses each name to one row — its canonical copy, in
// the operator's order below — and keeps the others on `row.variants` so they
// stay inspectable. Nothing is removed from the index or the disk.
//
// Placing a path is decided by where its skill directory really lives (symlinks
// followed), so a link into `.archive` cannot pose as a live skill.
const CANONICAL_ROOTS = Object.freeze([
  { rank: 0, dir: '.claude/skills', state: 'live' },
  { rank: 1, dir: '.agents/skills', state: 'live' },
  { rank: 2, dir: '.claude/plugins/cache', state: 'live' },
  { rank: 2, dir: '.codex/plugins/cache', state: 'live' },
  { rank: 2, dir: '.codex/plugins/marketplaces', state: 'live' },
  { rank: 3, dir: '.hermes/skills', state: 'live' },
  { rank: 4, dir: '.hermes/skills/.archive', state: 'retired' },
]);
const _originCache = new Map();

function pathOrigin(file, home = os.homedir()) {
  const real = fs.realpathSync.native ? fs.realpathSync.native(file) : fs.realpathSync(file);
  // `.archive` is hidden, so it is named first: hidden roots are only scanned when declared.
  for (const root of CANONICAL_ROOTS) {
    const base = path.join(home, ...root.dir.split('/'));
    if (real === base || real.startsWith(base + path.sep)) return root;
  }
  // Anything outside the declared order (omp-head, a stray checkout) ranks after
  // the live trees and before the archive.
  return { rank: 3.5, state: 'live' };
}

// Where each distinct directory of a row's copies lands in the canonical order.
function rowOrigins(row, home) {
  const dirs = new Set();
  for (const p of [row.path, ...(row.duplicate_paths || []), ...(row.registrations || []).map(r => r.path)]) {
    if (p) dirs.add(path.dirname(p));
  }
  const out = [];
  for (const dir of dirs) {
    const known = _originCache.get(dir);
    if (known) { out.push(known); continue; }
    try { const o = pathOrigin(dir, home); _originCache.set(dir, o); out.push(o); } catch { /* gone from disk */ }
  }
  return out;
}

// The supplied home is the canonical order's anchor and stays part of each row's
// sort key, so rankSkills' per-array index (keyed on the array alone) is rebuilt
// when a caller ranks the same array under a different home.
function variantOrder(build, home) {
  if (!build.varKey || build.varKey.home !== home) {
    for (const d of build.docs) {
      const s = d.s;
      const origins = rowOrigins(s, home);
      s._canonicalRank = origins.length ? Math.min(...origins.map(o => o.rank)) : 3.5;
      s._retired = origins.length > 0 && origins.every(o => o.state === 'retired');
      // Plan Step 2.1: canonical tree first, then the copy that represents the
      // most physical copies, then the highest content hash. Retirement is a
      // placement state, so a non-archived copy of the same bytes outranks an
      // archived one whatever tree it came from; it still loses to a live tree.
      d._varKey = [s._retired ? 1 : 0, s._canonicalRank, -(s.distinct_paths || 0), s.content_sha256 || ''];
    }
    build.varKey = { home };
  }
  return build.varKey;
}

const stripPrivate = (s) => { const { _canonicalRank, _retired, ...rest } = s; return rest; };

// `ranked` already carries each row's sort key (`_varKey`); rankSkills sets it.
function collapseSameName(ranked) {
  if (ranked.length < 2) return ranked;
  const groups = new Map();
  for (const r of ranked) {
    const key = r.name || r.key;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const out = [];
  for (const [name, rows] of groups) {
    if (rows.length === 1) { out.push(stripPrivate(rows[0])); continue; }
    const order = rows.map((r, i) => ({ r, i })).sort((a, b) => {
      const ka = a.r._varKey;
      const kb = b.r._varKey;
      if (ka && kb) {
        if (ka[0] !== kb[0]) return ka[0] - kb[0];
        if (ka[1] !== kb[1]) return ka[1] - kb[1];
        if (ka[2] !== kb[2]) return ka[2] - kb[2];
        if (ka[3] !== kb[3]) return ka[3] < kb[3] ? 1 : -1;
      }
      return a.i - b.i; // equal on every criterion: keep the ranking order
    });
    const canonical = order[0].r;
    const suppressed = order.slice(1).map(o => o.r);
    const row = { ...stripPrivate(canonical), aliases: [...new Set(suppressed.reduce((a, r) => [...a, ...(r.aliases || [])], canonical.aliases || []))] };
    // Callers other than buildSkillIndex (the router's pool) pass plain records
    // with no registrations; those keep only the fields they had.
    const hadLocations = Array.isArray(canonical.registrations) || Array.isArray(canonical.duplicate_paths);
    if (hadLocations) {
      // registrations are appended, never reordered (keyed lookups elsewhere rely on the canonical's first).
      row.registrations = (canonical.registrations || []).slice();
      row.duplicate_paths = (canonical.duplicate_paths || []).slice();
      for (const r of suppressed) {
        for (const reg of r.registrations || []) if (!row.registrations.some(x => x.catalog_id === reg.catalog_id)) row.registrations.push(reg);
        for (const p of r.duplicate_paths || []) if (!row.duplicate_paths.includes(p)) row.duplicate_paths.push(p);
      }
    }
    row.variant_count = suppressed.length + 1;
    row.variants = suppressed.map(r => ({ name, path: r.path, source: r.source, content_sha256: (r.content_sha256 || '').slice(0, 8), score: r.score }));
    out.push(row);
  }
  return out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

// ─── Ranking ────────────────────────────────────────────────────────────────
//
// Weighted term matching. The previous ranker added a flat bonus for every query
// word found anywhere inside a field (substring), so ordinary words ("to", "is",
// "the") scored on almost every skill and a long natural request drowned its own
// signal. Measured 2026-11-24 on 34 queries: the right skill ranked first for 53%
// of all queries and 41% of long requests.
//
// Now: words are lower-cased, accent-folded, split on non-alphanumerics, lightly
// stemmed, and stop-words are dropped. Each remaining word is worth its rarity
// across the whole index (inverse document frequency), scored separately in the
// name, the description (diminishing returns, length-normalised) and the triggers.
// A skill that covers more of the query's informative words beats one that matches
// a single word hard. An exact name always wins. A query made only of stop-words
// falls back to the old substring behaviour, so it never returns less than before.
//
// searchSkills() keeps its signature and result shape (the skill fields plus a
// numeric `score`); rankSkills() is the same ranking over any array, for tests.
// The result holds one row per name: other versions of the same name ride on
// that row's `variants` (see collapseSameName). rankSkills takes an optional
// fourth argument { home } that anchors the canonical order, for tests.

// Evidence for these values: evidence/skill-ranker-eval.py (dev set), then the hold-out set once.
const RANK = { K1: 1.2, B: 0.6, NAME: 3, DESC: 1, TRIG: 1.5, PREFIX: 0.5, COVER: 0.7 };

const STOP = new Set((
  'a about after again all also an and any are as at be because been before being between both but by can could did do does doing ' +
  'for from get got give had has have her here him his how i if in into is it its just let lets make may me more most my need no not ' +
  'of off on one only or other our out over please same should show so some such tell than that the their them then there these they ' +
  'this those to too up us very want was we were what when where which who whom why will with would you your'
).split(' '));

// Deliberately small: enough to make "hooks"/"hook", "scheduled"/"schedule" and
// "verifying"/"verify" meet, and nothing that could merge two different words.
function stem(w) {
  if (w.length <= 3 || /^\d+$/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) w = w.slice(0, -3) + 'y';
  else if (w.endsWith('sses')) w = w.slice(0, -2);
  else if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.endsWith('ied') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('ing') && w.length > 5) {
    w = w.slice(0, -3);
    if (/([^aeiou])\1$/.test(w) && !/(ll|ss|zz)$/.test(w)) w = w.slice(0, -1);
  } else if (w.endsWith('ed') && w.length > 4) {
    w = w.slice(0, -2);
    if (/([^aeiou])\1$/.test(w) && !/(ll|ss|zz)$/.test(w)) w = w.slice(0, -1);
  }
  if (w.endsWith('e') && w.length > 3) w = w.slice(0, -1);
  return w;
}

// Folded, lower-cased words with stop-words removed, before stemming.
function rankWords(text) {
  const out = [];
  const folded = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  for (const w of folded.split(/[^a-z0-9]+/)) {
    if (!w || STOP.has(w)) continue;
    if (w.length < 2 && !/\d/.test(w)) continue;
    out.push(w);
  }
  return out;
}

function rankTerms(text) {
  return rankWords(text).map(stem);
}

// People write "mcp toon" for a skill named "mcptoon" and "secondbrain" for
// "second-brain". Both directions earn name-level credit, never extra weight:
//   - two adjacent query words whose joined form is a name word of the skill
//     credit both words ("mcp toon" -> mcptoon);
//   - one query word that equals two adjacent name words joined credits that word.
// As an extra high-weight term it let eight "reverse-engineering-*" names outrank
// the skill whose description is the real match.
function joinedPairs(words) {
  const out = [];
  for (let i = 0; i + 1 < words.length; i++) out.push(stem(words[i] + words[i + 1]));
  return out;
}

// Per-array index (document frequencies, per-field term maps), cached for as long
// as the same array is passed in. buildSkillIndex() hands back one array for 60 s.
const _rankCache = new WeakMap();

function buildRankIndex(skills) {
  const hit = _rankCache.get(skills);
  if (hit && hit.n === skills.length) return hit;

  const df = new Map();
  const docs = [];
  const nameAll = new Set();
  let descTotal = 0;
  for (const s of skills) {
    const baseT = new Set();
    const joinT = new Set();
    for (const x of [s.name, s.key, ...(s.aliases || [])]) {
      const words = rankWords(x);
      for (const w of words) baseT.add(stem(w));
      for (const j of joinedPairs(words)) joinT.add(j);
    }
    const nameArr = [...baseT];
    for (const t of nameArr) nameAll.add(t);
    const descTerms = rankTerms(s.description);
    const desc = new Map();
    for (const t of descTerms) desc.set(t, (desc.get(t) || 0) + 1);
    const trig = new Set(rankTerms((s.triggers || []).join(' ')));
    for (const t of new Set([...nameArr, ...desc.keys(), ...trig])) df.set(t, (df.get(t) || 0) + 1);
    descTotal += descTerms.length;
    docs.push({
      s, name: new Set(nameArr), nameArr, joined: joinT, desc, descLen: descTerms.length, trig,
      lname: String(s.name || '').toLowerCase(),
      lkey: String(s.key || '').toLowerCase(),
      laliases: (s.aliases || []).map(a => String(a).toLowerCase()),
    });
  }
  const N = skills.length || 1;
  const built = {
    n: skills.length,
    docs,
    avgDesc: descTotal / N || 1,
    hasName: (t) => nameAll.has(t),
    idf: (t) => { const n = df.get(t) || 0; return Math.log(1 + (N - n + 0.5) / (n + 0.5)); },
  };
  _rankCache.set(skills, built);
  return built;
}

// The ranker this replaced, kept only for a query that is nothing but stop-words.
function legacyRank(skills, raw, limit) {
  const tokens = raw.toLowerCase().split(/\s+/).filter(t => t.length > 1);
  if (tokens.length === 0) return [];
  const scored = [];
  for (const s of skills) {
    const nameL = String(s.name || '').toLowerCase();
    const descL = String(s.description || '').toLowerCase();
    const trigL = (s.triggers || []).join(' ').toLowerCase();
    const dirL = String(s.key || '').toLowerCase();
    let score = 0;
    for (const t of tokens) {
      if (nameL.includes(t)) score += 10;
      if (descL.includes(t)) score += 4;
      if (trigL.includes(t)) score += 3;
      if (dirL.includes(t)) score += 2;
    }
    if (score > 0) scored.push({ ...s, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

function rankSkills(skills, query, limit = 10, options = {}) {
  const raw = String(query || '').trim();
  if (!raw || !Array.isArray(skills) || skills.length === 0) return [];
  const words = rankWords(raw);
  if (words.length === 0) return legacyRank(skills, raw, limit);
  const ix = buildRankIndex(skills);
  const order = variantOrder(ix, options.home || os.homedir());
  const q = [...new Set(words.map(stem))].slice(0, 64);
  const at = new Map(q.map((t, i) => [t, i]));
  const pairs = [];
  for (let i = 0; i + 1 < words.length; i++) {
    const j = stem(words[i] + words[i + 1]);
    const a = at.get(stem(words[i]));
    const b = at.get(stem(words[i + 1]));
    if (ix.hasName(j) && a !== undefined && b !== undefined && a !== b) pairs.push({ j, a, b });
  }
  const qIdf = q.map(t => ix.idf(t));
  const totalIdf = qIdf.reduce((a, b) => a + b, 0) || 1;
  const lq = raw.toLowerCase();

  const scored = [];
  const ws = new Array(q.length);
  for (const d of ix.docs) {
    for (let i = 0; i < q.length; i++) {
      const t = q[i];
      let w = 0;
      if (d.name.has(t) || d.joined.has(t)) w += RANK.NAME;
      else if (t.length >= 4 && d.nameArr.some(n => n.length >= 4 && (n.startsWith(t) || t.startsWith(n)))) w += RANK.NAME * RANK.PREFIX;
      const tf = d.desc.get(t);
      if (tf) w += RANK.DESC * (tf * (RANK.K1 + 1)) / (tf + RANK.K1 * (1 - RANK.B + RANK.B * d.descLen / ix.avgDesc));
      if (d.trig.has(t)) w += RANK.TRIG;
      ws[i] = w;
    }
    for (const p of pairs) {
      if (d.name.has(p.j)) { ws[p.a] = Math.max(ws[p.a], RANK.NAME); ws[p.b] = Math.max(ws[p.b], RANK.NAME); }
    }
    let sum = 0;
    let matchedIdf = 0;
    for (let i = 0; i < q.length; i++) if (ws[i] > 0) { sum += qIdf[i] * ws[i]; matchedIdf += qIdf[i]; }
    let score = sum > 0 ? sum * Math.pow(matchedIdf / totalIdf, RANK.COVER) : 0;
    if (d.lname && (lq === d.lname || lq === d.lkey || d.laliases.includes(lq))) {
      score += 1000;                                   // an exact name always wins
    } else if (d.lname.length >= 6 && /[-_:]/.test(d.lname) && lq.includes(d.lname)) {
      score += 40;                                     // a hyphenated name written inside the query
    }
    // The entry keeps its canonical key, so rows sharing a name are grouped and
    // ordered by it before the slice decides which names make the cut.
    if (score > 0) scored.push({ ...d.s, score: Math.round(score * 10) / 10, _varKey: d._varKey });
  }
  return collapseSameName(scored).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

function searchSkills(query, limit = 10, options = {}) {
  const index = buildSkillIndex();
  const exact = String(query || "").startsWith("skill::") ? index.filter(s => s.registrations?.some(r => r.catalog_id === query)) : [];
  const ranked = exact.length ? exact.slice(0, limit).map(s => ({ ...s, score: 1000 })) : rankSkills(index, query, limit, options);
  return ranked.map(skill => ({ ...skill, ...catalogMetadata(skill, options.client) }));
}

function loadSkill(name, options = {}) {
  const skills = buildSkillIndex();
  const want = String(name || '').trim();
  if (!want) return { error: 'name is required' };
  const lower = want.toLowerCase();
  const match = rows => rows.find(s => s.name.toLowerCase() === lower)
    || rows.find(s => s.key.toLowerCase() === lower)
    || rows.find(s => s.aliases.some(a => a.toLowerCase() === lower));
  let hit;
  let matches = [];
  if (want.startsWith('skill::')) {
    hit = skills.find(s => s.registrations?.some(r => r.catalog_id === want));
  } else {
    const old = match(buildLegacySkillIndex());
    if (old) hit = skills.find(s => s.path === old.path);
    matches = skills.filter(s => s.name.toLowerCase() === lower || s.key.toLowerCase() === lower
      || s.aliases.some(a => a.toLowerCase() === lower));
    if (!hit && matches.length > 1) return { error: `Skill "${want}" is ambiguous`,
      matches: matches.map(s => ({ name: s.name, key: s.key, catalog_id: s.catalog_id })),
      hint: 'Use an exact catalog_id from search_skills.' };
    if (!hit) hit = match(skills);
  }
  if (!hit) {
    const suggestions = skills.filter(s => s.name.toLowerCase().includes(lower) || lower.includes(s.name.toLowerCase()))
      .slice(0, 8).map(s => s.key);
    return { error: `Skill "${want}" not found in the index`, suggestions,
      hint: 'Use search_skills to find the exact name. Names already in your startup listing can also go straight to the Skill tool.' };
  }
  const requestedRegistration = hit.registrations?.find(r => r.catalog_id === want);
  const loadPath = requestedRegistration?.path || hit.path;
  let content;
  try { content = fs.readFileSync(loadPath, 'utf8'); } catch (e) { return { error: e.message }; }
  const metadata = catalogMetadata(hit, options.client);
  if (hit.catalog_id) {
    metadata.loaded_asset_id = `path-sha256:${require('crypto').createHash('sha256').update(fs.realpathSync(loadPath)).digest('hex')}`;
    metadata.changed_source_since_index = metadata.loaded_asset_id !== hit.asset_id;
    metadata.loaded_catalog_id = requestedRegistration?.catalog_id || hit.catalog_id;
    metadata.loaded_source_namespace = requestedRegistration?.namespace || hit.registrations[0].namespace;
    metadata.indexed_content_sha256 = hit.content_sha256;
    metadata.content_sha256 = require('crypto').createHash('sha256').update(content).digest('hex');
    metadata.changed_since_index = metadata.content_sha256 !== hit.content_sha256;
    if (matches.length > 1) metadata.alternative_catalog_ids = matches.map(s => s.catalog_id);
  }
  return { name: hit.name, key: hit.key, source: hit.source, plugin: hit.plugin,
    path: loadPath, bytes: content.length, content, ...metadata };
}

module.exports = {
  LOCAL_SKILLS,
  MAX_SKILL_DEPTH,
  parseFrontmatter,
  walkSkillRoot,
  buildSkillIndex,
  searchSkills,
  rankSkills,
  collapseSameName,
  rankTerms,
  loadSkill,
  catalogMetadata,
  skillCatalogStatus,
  catalogReadOnly,
};
