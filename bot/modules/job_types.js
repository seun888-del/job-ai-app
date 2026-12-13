// "Another job type" (Dec 2026): besides the job titles from their CV (profile.searchTerms, the
// main search), a user can add other kinds of job to apply for (profile.jobTypes). Each extra type
// is searched like the main one but checked on its own rules: a wider match, the CV and letter
// written around transferable skills (never claiming the job title), at most EXTRA_DAILY of the
// day's applications while the main search still has jobs waiting, and searched first for a
// while after it is added so the user sees jobs for it quickly.
//
// profile.jobTypes: [{ id, title, titles: [..], cvId: '' (best of their CVs) | id, addedAt }]
const titleMatch = require('./title_match');

const EXTRA_DAILY = 8;          // applications a day for extra job types while the main search has jobs
const FRESH_MS = 30 * 60 * 1000; // a new type is searched and checked first for 30 minutes
const MAX_TYPES = 5;
const FEED_TERMS = 15;           // the job feed takes at most 15 titles

const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
const lower = (t) => clean(t).toLowerCase();

function typesOf(profile) {
  return (Array.isArray(profile && profile.jobTypes) ? profile.jobTypes : [])
    .filter((t) => t && t.id && Array.isArray(t.titles) && t.titles.some((x) => clean(x)))
    .slice(0, MAX_TYPES);
}

// Every title to search: the main ones first, then each extra type's, no repeats.
function allTitles(profile) {
  const seen = new Set(), out = [];
  const add = (t) => { const k = lower(t); if (k && !seen.has(k)) { seen.add(k); out.push(clean(t)); } };
  (profile.searchTerms || []).forEach(add);
  typesOf(profile).forEach((jt) => jt.titles.forEach(add));
  return out;
}

const isFresh = (jt, now = Date.now()) => !!jt && now - (Date.parse(jt.addedAt) || 0) < FRESH_MS;

// Titles for the job feed (15 at most): a type added in the last 30 minutes first, so its jobs
// come back straight away; then the main titles; then every other extra type keeps a few places.
function feedTitles(profile, now = Date.now()) {
  const types = typesOf(profile);
  const fresh = types.filter((jt) => isFresh(jt, now)).flatMap((jt) => jt.titles);
  const extra = types.filter((jt) => !isFresh(jt, now)).flatMap((jt) => jt.titles);
  const main = profile.searchTerms || [];
  const extraRoom = Math.min(extra.length, 6);
  const seen = new Set(), out = [];
  const add = (t) => { const k = lower(t); if (k && !seen.has(k) && out.length < FEED_TERMS) { seen.add(k); out.push(clean(t)); } };
  fresh.forEach(add);
  main.slice(0, Math.max(0, FEED_TERMS - out.length - extraRoom)).forEach(add);
  extra.forEach(add);
  main.forEach(add);
  return out;
}

// Which extra job type a job belongs to, or null for the main search. A title that fits one of
// the main job titles always counts as the main search (its normal rules apply).
function typeFor(jobTitle, profile) {
  const types = typesOf(profile);
  if (!types.length) return null;
  const main = titleMatch.compile(profile.searchTerms || []);
  if (main.length && titleMatch.titleMatches(jobTitle, main)) return null;
  return types.find((jt) => titleMatch.titleMatches(jobTitle, titleMatch.compile(jt.titles))) || null;
}

// ── Cleaner related-title suggestions ─────────────────────────────────────────
// Related titles from the job feed include odd ones ("Investor Recruitment Consultant") and
// senior ones an entry-level person would only be skipped for. A suggestion is kept when every
// word it adds to the title it came from is a common job-title word or appears in the user's CV.
const SENIOR = /\b(senior|snr|sr|lead|principal|head of|director|vp|vice president|chief)\b/i; // same words as the scorer's senior-role skip
const TOP = /\b(head of|director|vp|vice president|chief)\b/i;
const COMMON = new Set(('junior trainee graduate apprentice assistant associate entry level internal external in house inhouse ' +
  'permanent temporary temp contract part time full time remote hybrid desk based field ' +
  'it tech technical technology digital software data engineering construction industrial manufacturing logistics warehouse ' +
  'education teaching school schools healthcare health care social nursing medical clinical pharmacy dental public sector government ' +
  'finance financial accountancy accounting legal hr human resources commercial retail hospitality office admin administration ' +
  'sales marketing property estate estates energy engineering automotive transport driving security customer service support ' +
  'recruitment recruiting recruiter talent resourcing acquisition 360 delivery account desk perm executive business development ' +
  'uk london team trainee officer coordinator co ordinator advisor adviser consultant specialist partner administrator ' +
  'operative worker representative agent analyst').split(' '));
// Words a close variation of a title may add ("Junior Account Manager"); anything else is a
// different specialism ("Technical Account Manager") unless the CV mentions it.
const NEAR = new Set('junior trainee graduate apprentice assistant associate entry level'.split(' '));
const words = (t) => lower(t).replace(/[^a-z0-9+#]+/g, ' ').split(' ').filter(Boolean);

function cleanSuggestions(list, { base = [], cvText = '', level = '', have = [], near = false, anyWords = false } = {}) {
  const cv = new Set(words(cvText));
  const baseWords = new Set(base.flatMap(words));
  const taken = new Set(have.map(lower));
  const entry = ['entry', 'junior', 'graduate'].includes(String(level).toLowerCase());
  const mid = String(level).toLowerCase() === 'mid';
  const out = [], seen = new Set();
  for (const raw of list || []) {
    const t = clean(raw);
    const k = lower(t);
    if (!t || t.length > 60 || taken.has(k) || seen.has(k)) continue;
    if (entry && SENIOR.test(t) && !base.some((b) => SENIOR.test(b))) continue;
    if (mid && TOP.test(t)) continue;
    const added = words(t).filter((w) => !baseWords.has(w));
    if (!anyWords && added.some((w) => !(near ? NEAR : COMMON).has(w) && !cv.has(w))) continue;
    seen.add(k); out.push(t);
  }
  return out;
}

module.exports = { EXTRA_DAILY, FRESH_MS, MAX_TYPES, typesOf, allTitles, feedTitles, typeFor, isFresh, cleanSuggestions };
