'use strict';
/**
 * skill-judge: a small model that reads ONE prompt and the router's few candidates (our skills, plugin skills, MCP tools) and says which one
 * clearly applies, or none. The word ranker finds candidates; it cannot tell "start work on that" from the Concord tool start_work. This can.
 *
 * Rules it keeps (each has a test in tests/skill-judge.test.cjs):
 *   - It fails open. A slow, absent or confused model means "no verdict", and the router then does exactly what it did before the judge existed.
 *   - It never waits longer than timeout_ms (the hook itself is killed at 3 s), and a breaker stops asking for breaker_minutes after
 *     breaker_fails transport failures in a row, so a model that is down costs one slow prompt, not every prompt.
 *   - It sends only the words you typed (pasted blocks are already removed by the pool library; secret-looking assignments, long tokens and
 *     e-mail addresses are redacted here, and the text is cut at intent_chars) plus the candidates' names and descriptions. No credentials: the
 *     endpoint is a local Ollama, and its host must be on an allow list, so a mistyped address cannot send anything anywhere else.
 *   - It reads one strict JSON answer; anything else is "invalid" and counts as no verdict.
 *
 * Pure parts take plain data; the I/O parts (askJudge) take their fetch, clock and health file as arguments, so tests need no network.
 */

const DEFAULT_ALLOW_HOSTS = ['<JUDGE_HOST>', '127.0.0.1', 'localhost'];
// A kind with a floor of null is never offered. MCP tools are off by default: on 311 real prompts the judge picked a tool 6 times and none was clearly right.
const DEFAULT_FLOORS = { skill: 8, plugin: 10, tool: null };
const PER_KIND_MAX = { skill: 3, plugin: 2, tool: 3 };

// v2: stricter than the first wording and with five examples that are none of the evaluation prompts (evidence/judge-system-v2.txt is a copy).
const SYSTEM_PROMPT = [
  "You are a strict filter for a coding assistant. The user typed a message. Below it is a numbered list of things the assistant could load before starting: written procedures (skills), skills that come with plugins, and MCP tools.",
  "Pick ONE only if the message itself asks for the job that item's description says it is for, so that loading it first would clearly help. Otherwise answer null.",
  "Rules:",
  "1. Shared words are not enough. A message that only mentions a topic, complains, asks what happened, or asks a question is not a request for a capability.",
  "2. A message that leans on earlier conversation (\"that\", \"it\", \"what we were doing\", \"resume\", \"yes\") names no task: null.",
  "3. Talk about skills, plugins, tools, hooks, prompts, memory, the assistant itself, or files and attachments is not a task for an item, unless its description is about exactly that.",
  "4. About 8 in 10 messages need none. When unsure, null.",
  "Examples:",
  "Message: can we start work on that?",
  "List: 1. [tool] mcp__concord__start_work: Register an agent and claim files before editing.",
  "Answer: {\"pick\": null}",
  "Message: then resume what we were doing",
  "List: 1. [tool] mcp__hexstrike__resume_process: Resume a paused scan process.",
  "Answer: {\"pick\": null}",
  "Message: ssh to judge host keeps timing out and the host looks unreachable, what should I check first",
  "List: 1. [skill] fleet-host-unreachable: Diagnose a host that does not answer ssh or ping over the tailnet.",
  "Answer: {\"pick\": 1}",
  "Message: did the backup restore proof pass last night?",
  "List: 1. [skill] fleet-daily-brief: Read the morning brief page. 2. [skill] fleet-backup-restore-proof: Prove a backup by restoring it.",
  "Answer: {\"pick\": 2}",
  "Message: make sure when exiting the session it closes too if possible",
  "List: 1. [skill] session-continuity-handoff: Write a handoff so a new session can continue the work.",
  "Answer: {\"pick\": null}",
  "Answer with JSON only: {\"pick\": <number from the list>} or {\"pick\": null}.",
].join('\n');

// The options that decide HOW Ollama loads a model (the context size above all). A request that asks for different ones makes Ollama unload the model and
// load it again, 3 to 5 s, which is longer than the hook may wait: measured Nov 26 2026, a warm-up sent with default options made every judge call after
// it time out. So the judge's own requests and its warm-up share these. Sampling options (temperature, answer length) do not affect loading.
const LOAD_OPTIONS = { num_ctx: 2048 };

const isInt = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
const isPos = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;

// ─── Table block ─────────────────────────────────────────────────────────────

/** Validate the table's judge block. Returns { cfg, errors }: cfg is null when there is no judge or the block is bad (the router then has no judge). */
function compileJudge(raw) {
  if (raw === undefined || raw === null) return { cfg: null, errors: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { cfg: null, errors: ['judge must be an object'] };
  const errors = [];
  const mode = raw.mode === undefined ? 'off' : raw.mode;
  if (mode !== 'off' && mode !== 'inject') errors.push('mode must be off or inject');
  if (errors.length) return { cfg: null, errors };
  if (mode === 'off') return { cfg: { mode: 'off' }, errors: [] };

  const allowHosts = raw.allow_hosts === undefined ? DEFAULT_ALLOW_HOSTS
    : (Array.isArray(raw.allow_hosts) && raw.allow_hosts.length && raw.allow_hosts.every(h => typeof h === 'string' && h) ? raw.allow_hosts : null);
  if (!allowHosts) errors.push('allow_hosts must be a list of host names');

  let endpoint = '';
  if (typeof raw.endpoint !== 'string' || !raw.endpoint) errors.push('endpoint is required');
  else {
    let u = null;
    try { u = new URL(raw.endpoint); } catch { u = null; }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) errors.push('endpoint must be an http or https address');
    else if (u.username || u.password) errors.push('endpoint must not carry a user name or password');
    else if (allowHosts && !allowHosts.includes(u.hostname)) errors.push(`host ${u.hostname} is not allowed (allow_hosts: ${allowHosts.join(', ')})`);
    else endpoint = raw.endpoint.replace(/\/+$/, '');
  }
  if (typeof raw.model !== 'string' || !raw.model) errors.push('model is required');

  const timeoutMs = raw.timeout_ms === undefined ? 1800 : raw.timeout_ms;
  // The hook is killed at 3 s: start-up, ranking and rendering need about half a second, so the model gets at most 2.4 s.
  if (!isInt(timeoutMs, 200, 2400)) errors.push('timeout_ms must be a whole number from 200 to 2400');
  const acceptScore = raw.accept_score === undefined ? 30 : raw.accept_score;
  if (!(acceptScore === 0 || isPos(acceptScore))) errors.push('accept_score must be 0 (always ask) or a number above 0');
  const maxCandidates = raw.max_candidates === undefined ? 6 : raw.max_candidates;
  if (!isInt(maxCandidates, 1, 10)) errors.push('max_candidates must be a whole number from 1 to 10');
  const intentChars = raw.intent_chars === undefined ? 400 : raw.intent_chars;
  if (!isInt(intentChars, 100, 2000)) errors.push('intent_chars must be a whole number from 100 to 2000');
  const descChars = raw.desc_chars === undefined ? 160 : raw.desc_chars;
  if (!isInt(descChars, 40, 400)) errors.push('desc_chars must be a whole number from 40 to 400');
  const breakerFails = raw.breaker_fails === undefined ? 2 : raw.breaker_fails;
  if (!isInt(breakerFails, 1, 10)) errors.push('breaker_fails must be a whole number from 1 to 10');
  const breakerMinutes = raw.breaker_minutes === undefined ? 5 : raw.breaker_minutes;
  if (!isInt(breakerMinutes, 1, 120)) errors.push('breaker_minutes must be a whole number from 1 to 120');
  const pickMaxNone = raw.pick_max_none === undefined ? 0.2 : raw.pick_max_none;
  if (!(isPos(pickMaxNone) && pickMaxNone <= 1)) errors.push('pick_max_none must be a number above 0 and at most 1');
  const vetoMinNone = raw.veto_min_none === undefined ? 0.9 : raw.veto_min_none;
  if (!(vetoMinNone === 0 || (typeof vetoMinNone === 'number' && vetoMinNone >= 0.5 && vetoMinNone <= 1))) errors.push('veto_min_none must be 0 (off) or a number from 0.5 to 1');
  const keepAlive = raw.keep_alive === undefined ? '30m' : raw.keep_alive;
  if (typeof keepAlive !== 'string' || !keepAlive) errors.push('keep_alive must be a string such as 30m');

  const floors = { ...DEFAULT_FLOORS };
  if (raw.floors !== undefined) {
    if (!raw.floors || typeof raw.floors !== 'object' || Array.isArray(raw.floors)) errors.push('floors must be an object');
    else for (const k of Object.keys(DEFAULT_FLOORS)) {
      if (raw.floors[k] === undefined) continue;
      if (k === 'tool' && raw.floors[k] === null) floors[k] = null;
      else if (!isPos(raw.floors[k])) errors.push(`floors.${k} must be a number above 0${k === 'tool' ? ' or null' : ''}`);
      else floors[k] = raw.floors[k];
    }
  }
  if (errors.length) return { cfg: null, errors };
  // The tool-turn judge's own block (lib/skill-toolturn.cjs). A bad one is reported and leaves only that part off: the prompt judge above is unaffected.
  const out = { mode, endpoint, model: raw.model, timeoutMs, acceptScore, maxCandidates, intentChars, descChars, breakerFails, breakerMinutes, keepAlive, pickMaxNone, vetoMinNone, floors, allowHosts };
  const toolErrors = [];
  if (raw.tools !== undefined) {
    const r = require('./skill-toolturn.cjs').compileTools(raw.tools);
    out.tools = r.cfg;
    for (const e of r.errors) toolErrors.push(`tools: ${e}`);
  }
  return { cfg: out, errors: toolErrors };
}

// ─── Candidates ──────────────────────────────────────────────────────────────

function clipDescription(d, max) {
  const s = String(d == null ? '' : d).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
}

/**
 * The numbered list the judge sees: ours first, then plugin skills, then MCP tools; each kind only above its own floor and only its best few.
 * `ranked` is { own, plug, tools }: arrays of { name, key, score, description } (tools: { key, server, score, description }) sorted best first.
 */
function candidatesFrom(ranked, cfg) {
  const out = [];
  const seen = new Set();
  const take = (arr, kind, floor, max, usable) => {
    if (floor === null) return;
    let n = 0;
    for (const r of Array.isArray(arr) ? arr : []) {
      if (n >= max) break;
      if (!r || typeof r.score !== 'number' || !(r.score >= floor) || (usable && !usable(r))) continue;
      const key = r.key || r.name;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ kind, key, name: kind === 'tool' ? key : (r.name || key), score: r.score, description: clipDescription(r.description, cfg.descChars), ref: r });
      n++;
    }
  };
  const r = ranked || {};
  take(r.own, 'skill', cfg.floors.skill, PER_KIND_MAX.skill);
  take(r.plug, 'plugin skill', cfg.floors.plugin, PER_KIND_MAX.plugin);
  take(r.tools, 'tool', cfg.floors.tool, PER_KIND_MAX.tool, t => !t.down && !t.gatewayOnly && t.callable !== false);
  return out.slice(0, cfg.maxCandidates).map((c, i) => ({ id: i + 1, ...c }));
}

/** Ask only when there is something to judge, and not when one of our skills already scores so high that the answer is not in doubt. */
function shouldAsk(cands, ownBest, cfg) {
  if (!Array.isArray(cands) || !cands.length) return false;
  if (cfg.acceptScore > 0 && ownBest >= cfg.acceptScore) return false;
  return true;
}

// ─── The request and the reply ───────────────────────────────────────────────

/** Secret-looking assignments, long tokens and e-mail addresses out; whitespace flattened. */
function redactForJudge(text) {
  return String(text == null ? '' : text)
    .replace(/(?<![A-Za-z0-9])(pass(?:word|wd)?|secret|token|api[_-]?key|authorization|bearer|credential)s?(["']?\s*[:=]\s*)\S+/gi, '$1$2<redacted>')
    .replace(/[A-Za-z0-9+/_-]{32,}/g, '<token>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\s+/g, ' ').trim();
}

function buildRequest(intent, cands, cfg) {
  const msg = redactForJudge(intent).slice(0, cfg.intentChars);
  const list = cands.map(c => `${c.id}. [${c.kind}] ${c.name}: ${c.description}`).join('\n');
  // The tool-turn judge reads activity, not a message: it brings its own instructions and label (lib/skill-toolturn.cjs). Nothing else sets them.
  const system = typeof cfg.systemPrompt === 'string' && cfg.systemPrompt ? cfg.systemPrompt : SYSTEM_PROMPT;
  const label = typeof cfg.inputLabel === 'string' && cfg.inputLabel ? cfg.inputLabel : 'Message';
  return {
    url: `${cfg.endpoint}/api/chat`,
    body: {
      model: cfg.model, stream: false, think: false, format: 'json', keep_alive: cfg.keepAlive, logprobs: true, top_logprobs: 5,
      options: { temperature: 0, num_predict: 16, ...LOAD_OPTIONS },
      messages: [{ role: 'system', content: system }, { role: 'user', content: `${label}: ${msg}\nList:\n${list}\nAnswer:` }],
    },
  };
}

/** The request that loads the model into memory without asking it anything (an empty prompt): loaded the way buildRequest's requests will use it. */
function warmRequest(cfg) {
  return { url: `${cfg.endpoint}/api/generate`, body: { model: cfg.model, keep_alive: cfg.keepAlive, stream: false, options: { ...LOAD_OPTIONS } } };
}

/** One strict JSON object with a "pick" that is null or the number of a listed candidate. Anything else is invalid. */
function parseVerdict(text, cands) {
  const bad = { status: 'invalid' };
  if (typeof text !== 'string') return bad;
  let o;
  try { o = JSON.parse(text.trim()); } catch { return bad; }
  if (!o || typeof o !== 'object' || Array.isArray(o) || !('pick' in o)) return bad;
  if (o.pick === null) return { status: 'none' };
  if (typeof o.pick !== 'number' || !Number.isInteger(o.pick)) return bad;
  const cand = (cands || []).find(c => c.id === o.pick);
  return cand ? { status: 'pick', cand } : bad;
}

/**
 * The probability the model gave to answering null, read from the token log-probabilities of its reply (Ollama: logprobs). Null when they are
 * missing or the reply has no "pick" key. A pick the model is unsure about has a high value here, so a threshold on it makes the judge stricter.
 */
function noneProbability(logprobs) {
  if (!Array.isArray(logprobs)) return null;
  let text = '';
  for (const t of logprobs) {
    const tok = t && typeof t.token === 'string' ? t.token : '';
    if (/"pick"\s*:\s*$/.test(text)) {
      const alts = Array.isArray(t.top_logprobs) && t.top_logprobs.length ? t.top_logprobs : [t];
      let p = 0;
      for (const a of alts) if (a && typeof a.token === 'string' && typeof a.logprob === 'number' && a.token.trim().startsWith('null')) p += Math.exp(a.logprob);
      return Math.min(1, p);
    }
    text += tok;
  }
  return null;
}

/**
 * What a verdict means for the router: 'pick' (use the judge's candidate: the model chose it and gave "none" at most pick_max_none),
 * 'veto' (drop the ranker's own match: the model chose nothing and gave "none" at least veto_min_none), or 'fallback' (do what the router did before
 * the judge existed: no verdict, an unsure one, or probabilities that could not be read).
 */
function judgeAction(verdict, cfg) {
  if (!verdict || typeof verdict.pNone !== 'number') return 'fallback';
  if (verdict.status === 'pick' && verdict.pNone <= cfg.pickMaxNone) return 'pick';
  if ((verdict.status === 'none' || verdict.status === 'pick') && cfg.vetoMinNone > 0 && verdict.pNone >= cfg.vetoMinNone) return 'veto';
  return 'fallback';
}

// ─── The hook's time ─────────────────────────────────────────────────────────

/**
 * The judge config with timeout_ms cut to what the hook has left. The hook is killed at 3 s, so the model gets at most hardStopMs minus the time
 * already spent (start-up, ranking). Null when under 400 ms is left: that is not worth a request. The table's own config is never changed.
 */
function budgetFor(cfg, elapsedMs, hardStopMs = 2800) {
  if (!cfg || typeof cfg !== 'object') return null;
  const spent = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const left = Math.floor(hardStopMs - spent);
  if (left < 400) return null;
  return { ...cfg, timeoutMs: Math.min(cfg.timeoutMs, left) };
}

// ─── The breaker ─────────────────────────────────────────────────────────────

function breakerAllows(health, now) {
  if (!health || typeof health !== 'object') return true;
  const until = Number(health.until);
  return !(Number.isFinite(until) && until > now);
}

function breakerRecord(health, ok, now, cfg) {
  if (ok) return { fails: 0, until: 0 };
  const prev = health && typeof health === 'object' ? Number(health.fails) : 0;
  const fails = (Number.isFinite(prev) && prev > 0 ? Math.floor(prev) : 0) + 1;
  return { fails, until: fails >= cfg.breakerFails ? now + cfg.breakerMinutes * 60000 : 0 };
}

// ─── Asking ──────────────────────────────────────────────────────────────────

/**
 * Ask the model. Never throws. Resolves { status, cand?, ms } with status one of
 *   pick | none        the model answered (cand is the picked candidate)
 *   invalid            it answered, but not in the one allowed shape
 *   timeout | error    transport failure: these feed the breaker
 *   breaker            not asked: the breaker is open
 * `io` is { fetch, now, readHealth, writeHealth }; the health file is advisory, so a failing one never stops a judgement.
 */
async function askJudge({ intent, cands, cfg, io }) {
  const now = io.now || Date.now;
  const t0 = now();
  let health = null;
  try { health = io.readHealth ? io.readHealth() : null; } catch { health = null; }
  if (!breakerAllows(health, t0)) return { status: 'breaker', ms: 0 };

  const { url, body } = buildRequest(intent, cands, cfg);
  const ctl = new AbortController();
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(() => { try { ctl.abort(); } catch { /* already done */ } resolve({ timedOut: true }); }, cfg.timeoutMs); });
  let status = 'error';
  let cand;
  let pNone = null;
  try {
    const call = Promise.resolve().then(() => io.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal }));
    call.catch(() => { /* a call that lost the race must not become an unhandled rejection */ });
    const res = await Promise.race([call, deadline]);
    if (res && res.timedOut) status = 'timeout';
    else if (!res || !res.ok) status = 'error';
    else {
      let d = null;
      let readOk = true;
      try { d = await Promise.race([res.json(), deadline]); } catch { readOk = false; }
      if (d && d.timedOut) status = 'timeout';
      else if (!readOk) status = 'error';
      else {
        const v = parseVerdict(d && d.message && d.message.content, cands);
        status = v.status;
        cand = v.cand;
        pNone = noneProbability(d && d.logprobs);
      }
    }
  } catch (e) {
    status = e && e.name === 'AbortError' ? 'timeout' : 'error';
  } finally {
    clearTimeout(timer);
  }
  const t1 = now();
  try { if (io.writeHealth) io.writeHealth(breakerRecord(health, status !== 'timeout' && status !== 'error', t1, cfg)); } catch { /* advisory only */ }
  return { status, ...(cand ? { cand } : {}), pNone, ms: t1 - t0 };
}

module.exports = {
  DEFAULT_ALLOW_HOSTS, DEFAULT_FLOORS, SYSTEM_PROMPT, compileJudge, candidatesFrom, shouldAsk, redactForJudge, buildRequest, parseVerdict, noneProbability, judgeAction, budgetFor, warmRequest, breakerAllows, breakerRecord, askJudge,
};
