// AI fallback for job-application form questions.
//
// The deterministic answerers in linkedin.js / reed.js resolve the ~15 common
// question types by regex. Everything else previously got SKIPPED (left blank →
// validation error → the job was abandoned) or filled with a blunt "Yes" /
// first-option guess. This module is the fallback: when the deterministic rules
// don't match a question, ask the LICENSED backend LLM to pick the best option
// (or write a short answer) from the candidate's profile.
//
// HARD RULE — legally / financially sensitive questions (sponsorship, right to
// work / visa, background checks, salary, EEO gender/ethnicity/disability/
// veteran, nationality) are NEVER routed to the model. Those stay 100% on
// sensitiveYesNo() / resolveDropdownChoice() in the callers, which answer only
// from the user's own profile. isSensitiveQuestion() below is a second safety
// net so a mis-integration can't leak one of them to the LLM.
//
// Everything degrades gracefully: no license (dev) → aiEnabled() is false and we
// never call out; a backend error / rate-limit / timeout → we catch and return
// null, and the caller keeps its existing deterministic fallback.

const cfg = require('../config');
// Reuse the app's single LLM client (routes through the licensed backend). Held
// as the module object — not destructured — so `llm.llmChat` is resolved at call
// time (keeps prod behaviour and lets tests swap the implementation).
let llm = null;
try { llm = require('../../src/services/llm'); } catch (_) { llm = null; }

// Cache answers within a run so the same question isn't re-sent to the LLM (the
// #2 retry pass, or the same question recurring across jobs). Keyed by a
// normalised hash of question + option set.
const _cache = new Map();

// Lazily decide whether AI is reachable at all: a shipped build always has a
// license key in env; dev needs JOBBOT_ALLOW_LOCAL_LLM. If neither, stay off and
// never attempt a call (keeps the bot fast + silent when AI is unavailable).
// Only "on" is remembered: the licence can arrive after the first check (the extension
// loads it from storage, or the user activates mid-session), so "off" is re-checked each time.
let _enabled = false;
function aiEnabled() {
  if (!_enabled) {
    _enabled = !!(llm && typeof llm.llmChat === 'function') &&
      (!!process.env.JOBBOT_LICENSE_KEY || !!process.env.JOBBOT_ALLOW_LOCAL_LLM);
  }
  return _enabled;
}

// Second safety net — the callers already keep these on profile-only logic, but
// refuse here too so a future mis-wiring can never send them to the model.
const SENSITIVE_RE = /sponsor|right to work|work permit|\bvisa\b|authoris|authoriz|eligible.*work|entitled to work|permit to work|background check|criminal|\bdbs\b|security clearance|\bgender\b|\bsex\b|ethnic|\brace\b|racial|disab|veteran|sexual orientation|nationality|citizen|salary|compensation|remuneration|pay rate|rate of pay|hourly rate|per hour|\/hr\b|\bwage/i;
// Personal-name fields must come from the profile, never the model — otherwise the
// LLM invents a random name (e.g. it filled a made-up middle name on LinkedIn).
const NAME_RE = /\b(first|middle|last|given|family|sur|fore)\s*name\b|surname|forename|full name|your name|legal name|preferred name|middle initial/i;
function isSensitiveQuestion(q) { return SENSITIVE_RE.test(q || '') || NAME_RE.test(q || ''); }

function _key(kind, question, options) {
  const opt = (options || []).map(o => (o && o.text) || '').join('|');
  return `${kind}::${(question || '').toLowerCase().trim()}::${opt}`.slice(0, 600);
}

function _profileBlock(job) {
  const a = cfg.APPLICANT || {};
  const lines = [
    `- Years of professional experience: ${a.yearsExperience ?? 0}`,
    a.location ? `- Location: ${a.location}` : '',
    a.experienceLevel ? `- Seniority: ${a.experienceLevel}` : '',
    `- Notice period / availability: ${a.availability || 'immediately'}`,
    `- Willing to relocate: ${a.willingToRelocate ? 'yes' : 'no'}`,
    `- Holds a driving licence: ${a.drivingLicence ? 'yes' : 'no'}`,
  ];
  if (job && (job.title || job.company)) {
    lines.push(`- Applying for: ${job.title || 'a role'}${job.company ? ' at ' + job.company : ''}`);
  }
  return lines.filter(Boolean).join('\n');
}

// Pull the first JSON object out of a possibly chatty reply.
function _extractJson(s) {
  if (!s) return null;
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

// Match the LLM's chosen text back to one of the option objects (exact →
// substring → shared number). Returns the SAME object the caller passed in.
function _matchOption(choice, opts) {
  const c = (choice || '').toLowerCase().trim();
  if (!c) return null;
  let m = opts.find(o => (o.text || '').toLowerCase().trim() === c);
  if (m) return m;
  m = opts.find(o => { const t = (o.text || '').toLowerCase().trim(); return t && (t.includes(c) || c.includes(t)); });
  if (m) return m;
  const cn = c.match(/\d+/);
  if (cn) { m = opts.find(o => (o.text || '').includes(cn[0])); if (m) return m; }
  // Yes/No sentiment: a verbose model answer ("I do have strong skills",
  // "Absolutely") should still map to the Yes/No option rather than falling
  // through to null (which left a required radio blank → stuck form).
  const yesOpt = opts.find(o => /^\s*yes\b/i.test(o.text || ''));
  const noOpt  = opts.find(o => /^\s*no\b/i.test(o.text || ''));
  if (yesOpt || noOpt) {
    const neg = /\b(no|not|never|don'?t|doesn'?t|can'?t|cannot|haven'?t|hasn'?t|unable|false)\b/.test(c);
    const pos = /\b(yes|yeah|yep|i do|i have|i am|i can|absolutely|certainly|of course|sure|correct|true|agree|indeed)\b/.test(c);
    if (neg && noOpt) return noOpt;   // negation wins ("I do not have" → No)
    if (pos && yesOpt) return yesOpt;
  }
  return null;
}

const TIMEOUT_MS = 25000;

// Pick one option for a choice question (radio / dropdown / select).
// options: [{ text, ...anything }] — returns the SAME object that best matches
// the LLM's choice, or null (caller keeps its own deterministic fallback).
async function aiPickOption({ question, options, job, kind = 'field' }) {
  try {
    if (!aiEnabled()) return null;
    const q = (question || '').trim();
    if (q.length < 3) return null;
    if (isSensitiveQuestion(q)) return null; // never send sensitive to the model
    const opts = (options || []).filter(o => o && (o.text || '').trim());
    if (opts.length < 2) return null;

    const ck = _key('opt:' + kind, q, opts);
    if (_cache.has(ck)) return _matchOption(_cache.get(ck), opts);

    const list = opts.map((o, i) => `${i + 1}. ${o.text}`).join('\n');
    const prompt =
`You are completing a job application form for the candidate below. Choose the SINGLE best answer option for the question so this strong, employable candidate progresses in the application. For capability or willingness questions the candidate can reasonably meet, prefer an affirmative answer. For amount/experience questions, choose the option that matches the candidate's profile. Never claim a spoken language other than English, a certification, a licence or a qualification that is not in the profile: for those pick the lowest / \"no\" / \"none\" option. Questions about where the candidate lives must match the Location in the profile.

CANDIDATE PROFILE:
${_profileBlock(job)}

QUESTION: ${q}

OPTIONS:
${list}

Respond with ONLY JSON: {"choice": "<the exact option text you picked>"}. The value MUST be copied verbatim from the OPTIONS list above.`;

    const reply = await llm.llmChat(prompt, TIMEOUT_MS);
    const parsed = _extractJson(reply);
    const choice = parsed && parsed.choice != null ? String(parsed.choice) : '';
    if (!choice) return null;
    _cache.set(ck, choice);
    return _matchOption(choice, opts);
  } catch (err) {
    console.log(`  [AI] option fallback failed: ${(err && err.message) || err}`);
    return null;
  }
}

// Free-text answer for a text input or textarea. `long` → allow a short
// paragraph (textarea); otherwise keep it to a few words / a number (single-line
// input). Returns a string, or null (caller keeps its own fallback).
// `context` (e.g. the job advert) goes into the prompt only; the sensitive-question check
// looks at the question alone, since adverts mention pay and visas all the time.
async function aiTextAnswer({ question, job, long = false, context = '' }) {
  try {
    if (!aiEnabled()) return null;
    const q = (question || '').trim();
    if (q.length < 3) return null;
    if (isSensitiveQuestion(q)) return null;

    const ck = _key(long ? 'ta' : 'txt', context ? q + '|' + String(context).slice(0, 300) : q, null);
    if (_cache.has(ck)) return _cache.get(ck);

    const shape = long
      ? 'Write a concise, professional answer of 2-4 sentences.'
      : 'Answer in a few words or a single number only (no full sentence unless essential).';
    const prompt =
`Answer this job application question for the candidate below, truthfully and positively, to help them progress. ${shape}

CANDIDATE PROFILE:
${_profileBlock(job)}

${context ? `JOB ADVERT (use only facts from it, never invent details about the company):
${String(context).slice(0, 3000)}

` : ''}QUESTION: ${q}

Respond with ONLY the answer text — no preamble, no quotes, no labels.`;

    let reply = ((await llm.llmChat(prompt, TIMEOUT_MS)) || '').trim();
    reply = reply.replace(/^["'\s]+|["'\s]+$/g, '');
    if (!reply) return null;
    if (!long && reply.length > 120) reply = reply.split(/[.\n]/)[0].slice(0, 120).trim();
    if (!reply) return null;
    _cache.set(ck, reply);
    return reply;
  } catch (err) {
    console.log(`  [AI] text fallback failed: ${(err && err.message) || err}`);
    return null;
  }
}

// Answer MANY form fields in ONE call, using a full data "payload" about the candidate
// (their saved NHS/Trac details + profile) rather than one question at a time with little
// context. Each field: { id, label, kind, options?[] }. Returns { id: value } for the fields
// the model could answer from the payload; missing/unknown → omitted (never invented).
// Sensitive questions (legal / equality) are filtered out here as a second safety net;
// the caller answers those from the user's own stored values.
async function aiFillFields({ fields, payload, job, form = 'an NHS job application form (Trac)', usEnglish = false }) {
  if (!aiEnabled() || !Array.isArray(fields) || !fields.length) return {};
  // Reuse answers already given this session: the same question ("working with people",
  // "an example of flexibility") comes up on form after form, so ask the AI only once.
  const out = {};
  const keyOf = (f) => 'ff:' + String(f.label).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 200) + '|' + (f.options || []).join('/').toLowerCase();
  const safe = fields.filter((f) => f && f.label && !isSensitiveQuestion(f.label)).filter((f) => {
    const hit = _cache.get(keyOf(f));
    if (hit) { out[f.id] = hit; return false; }
    return true;
  });
  if (!safe.length) return out;
  const list = safe.map((f) => ({ id: f.id, question: String(f.label).slice(0, 300), type: f.kind, ...(f.options && f.options.length ? { options: f.options.slice(0, 40) } : {}) }));
  const prompt = `You are completing ${form} on behalf of the candidate below. Answer each form field using ONLY the candidate's data.

CANDIDATE DATA (JSON):
${JSON.stringify(payload || {}).slice(0, 7000)}

JOB: ${(job && job.title) || ''}${job && job.company ? ' at ' + job.company : ''}

FORM FIELDS (JSON):
${JSON.stringify(list)}

RULES:
- For a field with "options", the value MUST be the exact text of one option.
- For a text field, give just the value (no labels, no quotes around it).
- For a free-text question about the candidate's experience or suitability, write 2 to 4 first-person sentences grounded in their employment history. ${usEnglish ? 'American' : 'British'} English. No em or en dashes.
- If the data does not contain the answer and it cannot be clearly derived from it (addresses, dates, phone numbers, registration numbers you do not have), use null. NEVER invent facts.
- Yes/No questions about standard declarations or confirmations (e.g. "I confirm the information is true") are answered "Yes".
- "Have you worked for / been employed by this company before?": answer from the employment history, so "No" unless that employer is listed.
- Skills, tools or certificates: answer "Yes" only if the data shows them (skills list, duties, education); if the data does not mention them, use null.

Return ONLY JSON: {"answers":[{"id":<id>,"value":<string or null>}]}`;
  try {
    const raw = await llm.llmChat(prompt, Number(process.env.JOBBOT_AIFILL_MS || 60000)); if (process.env.JOBBOT_AIFILL_DEBUG) console.log('RAW', String(raw).slice(0, 800));
    const j = _extractJson(raw);
    const byId = new Map(safe.map((f) => [String(f.id), f]));
    for (const a of (j && Array.isArray(j.answers) ? j.answers : [])) {
      if (a && a.id != null && a.value != null && String(a.value).trim() && !/^null$/i.test(String(a.value).trim())) {
        out[a.id] = String(a.value).replace(/\s*[—–]\s*/g, ', ').trim();
        const f = byId.get(String(a.id)); if (f) _cache.set(keyOf(f), out[a.id]);
      }
    }
    return out;
  } catch (e) { console.log('  [AI] Form answers failed: ' + (e && e.message ? e.message : e)); return out; }
}

// The `ask` hook for ats_http_submit's Recruitee apply: answers a required question the
// profile doesn't cover, from the candidate's CV for this job (cvText). Experience and
// skills only get a "yes" when the CV shows them; practical yes/no questions (own laptop,
// internet, working hours) get "yes"; anything it can't know comes back null and the job
// waits for the user. No CV text, no AI: the caller hands the job over instead.
// Sensitive questions never reach the model (isSensitiveQuestion).
// The user's own answers to employer questions (the Dashboard's "answer once" card), keyed by
// the question's wording with case, punctuation and markup taken out.
function normQuestion(q) {
  return String(q || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').toLowerCase()
    .replace(/\(required\)|\*/g, ' ').replace(/[^a-z0-9£$%+ ]+/g, ' ').replace(/\s+/g, ' ').trim();
}
// A saved answer, shaped for this question's kind: true/false for yes/no, an option copied
// exactly for a choice, the text otherwise. null when it doesn't fit (the AI then sees it as a fact).
// A number of years ("3", "0") picked against range options ("Less than 1 year", "2-4 years",
// "5+ years", "None"). Returns the option that contains it, or null.
function _rangeOption(answer, opts) {
  const n = Number(String(answer).trim().replace(/\+$/, ''));
  if (!Number.isFinite(n) || !/^\d+\+?$/.test(String(answer).trim())) return null;
  for (const o of opts) {
    const t = String(o.text || '').toLowerCase().replace(/–|—/g, '-');
    let lo = null, hi = null, m;
    if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)/))) { lo = +m[1]; hi = +m[2]; }
    else if ((m = t.match(/(\d+)\s*\+|(\d+)\s*(?:years?\s*)?(?:or more|and above|plus)|(?:more than|over|at least)\s*(\d+)/))) { const v = +(m[1] || m[2] || m[3]); lo = /more than|over/.test(t) ? v + 0.001 : v; hi = Infinity; }
    else if ((m = t.match(/(?:less than|under|fewer than|below)\s*(\d+)/))) { lo = 0; hi = +m[1] - 0.001; }
    else if (/^\s*(none|no experience|no|0|zero)\b/.test(t)) { lo = 0; hi = 0; }
    else if ((m = t.match(/^\s*(\d+)\s*(?:years?)?\s*$/))) { lo = hi = +m[1]; }
    if (lo != null && n >= lo && n <= hi) return o;
  }
  return null;
}
function savedAnswerFor(q, myAnswers) {
  const k = normQuestion(q && q.body);
  const hit = k && (myAnswers || []).find((x) => x && normQuestion(x.q) === k);
  if (!hit || hit.a == null || String(hit.a).trim() === '') return null;
  const a = String(hit.a).trim();
  if (q.kind === 'boolean' || q.kind === 'legal') return /^(yes|y|true)$/i.test(a) ? true : /^(no|n|false)$/i.test(a) ? false : null;
  const opts = (q.options || []).filter((o) => o && o.text);
  if (/choice/.test(q.kind) || opts.length) { const o = _rangeOption(a, opts) || _matchOption(a, opts); return o ? o.text : null; }
  return a;
}
// Figures (billing, revenue, targets, deal sizes, placements, team sizes) must be stated by the
// candidate: a number in a written answer that isn't in the CV or their own answers is dropped.
// Years of experience may be counted from the CV's job dates, so small year counts are allowed.
const FIGURE_Q = /billing|revenue|turnover|quota|target|deal size|deal value|commission|placements|fee|budget|headcount|team size|how many (people|staff|hires|placements|clients|accounts)|£|\$|per cent|percent|%/i;
function _numbersBacked(answer, q, sources) {
  const nums = String(answer).match(/\d[\d,.]*/g) || [];
  if (!nums.length) return true;
  const hay = String(sources || '').replace(/,/g, '');
  const yearsQ = /year|how long/i.test(q) && !FIGURE_Q.test(q);
  return nums.every((n) => { const d = n.replace(/,/g, '').replace(/\.$/, ''); return hay.includes(d) || (yearsQ && Number(d) <= 50); });
}

function recruiteeAsk(job, cvText, myAnswers = []) {
  const cv = String(cvText || '').replace(/\s+\n/g, '\n').slice(0, 6000);
  const mine = (myAnswers || []).filter((x) => x && x.q && x.a != null && String(x.a).trim() !== '').slice(0, 30);
  const mineText = mine.map((x) => `- ${String(x.q).replace(/\s+/g, ' ').slice(0, 200)}: ${String(x.a).slice(0, 300)}`).join('\n');
  return async (q) => {
    // The candidate answered this exact question before: use their words, no AI.
    const own = savedAnswerFor(q, mine);
    if (own != null) return own;
    if (!cv || !aiEnabled() || isSensitiveQuestion(q.body)) return null;
    const choice = /choice/.test(q.kind), yesNo = q.kind === 'boolean';
    if (!choice && !yesNo && q.kind !== 'string' && q.kind !== 'text') return null;
    const opts = choice ? (q.options || []).filter((o) => o && o.text) : [];
    const ck = _key('rq:' + q.kind, q.body + '|' + (job && job.title) + '|' + mineText.length, opts);
    let v = _cache.get(ck);
    if (v === undefined) {
      const shape = yesNo ? 'Reply {"answer": true} or {"answer": false}.'
        : choice ? `Reply {"answer": "<one option copied exactly>"}. OPTIONS:\n${opts.map((o) => '- ' + o.text).join('\n')}`
        : q.kind === 'text' ? 'Reply {"answer": "<2 to 4 sentences in the first person>"}.'
        : 'Reply {"answer": "<a few words or a number>"}.';
      const prompt =
`You are filling in a job application for the candidate whose CV is below. Answer ONLY from facts in the CV, the profile and the candidate's own answers. Rules:
- Experience, skills, tools, industries, sales or management history, qualifications, licences: say yes / describe them ONLY if the CV or the candidate's own answers show them. If they do not, answer false, pick the "none" style option, or for a written answer reply {"answer": null}.
- Practical yes/no questions about the candidate's setup or willingness (own laptop or computer, internet connection, a mobile phone, working hours, working remotely, being self-employed or commission-based): answer true.
- Figures (billing, revenue, targets, quota, deal size, placements, team size, budgets, percentages): use ONLY a figure written in the CV or the candidate's own answers. Never estimate, round, calculate or pick a range for a figure that isn't written there: reply {"answer": null}, also for multiple-choice ranges.
- Years of experience may be counted from the job dates in the CV.
- Written questions asking for an example ("describe a time", "tell us about"), the candidate's motivation, approach or why this company or role: ALWAYS write the answer, 2 to 4 sentences in the first person, built from the duties and roles in the CV and the job title. Keep it general where the CV gives no detail. Never invent employers, figures, tools, qualifications or outcomes that are not in the CV.
- Languages: the languages in the CV, plus English for a UK or US candidate whose CV is written in English.
- University or qualification questions: answer from the education in the CV; if the CV has none, reply {"answer": null}.
- If the answer needs a fact you cannot know (device specs, a document they hold, a number not given), reply {"answer": null}.
- Never invent employers, years or tools.

PROFILE:
${_profileBlock(job)}
${mineText ? `\nTHE CANDIDATE'S OWN ANSWERS TO EARLIER EMPLOYER QUESTIONS:\n${mineText}\n` : ''}
CV:
${cv}

QUESTION: ${q.body}
${shape} Respond with ONLY that JSON.`;
      try {
        const parsed = _extractJson(await llm.llmChat(prompt, TIMEOUT_MS));
        v = parsed && parsed.answer != null && parsed.answer !== '' ? parsed.answer : null;
      } catch (err) {
        console.log(`  [AI] question fallback failed: ${(err && err.message) || err}`);
        return null; // not cached: a busy backend shouldn't stick
      }
      // A figure nobody wrote down: never sent.
      if (v != null && !yesNo && !_numbersBacked(v, String(q.body || ''), cv + '\n' + mineText)) v = null;
      _cache.set(ck, v);
    }
    if (v == null) return null;
    if (yesNo) return v === true || /^(true|yes)$/i.test(String(v));
    if (choice) { const o = _matchOption(String(v), opts); return o ? o.text : null; }
    return String(v);
  };
}

module.exports = { aiPickOption, aiTextAnswer, aiFillFields, recruiteeAsk, isSensitiveQuestion, aiEnabled, _matchOption, normQuestion, savedAnswerFor, _numbersBacked };
