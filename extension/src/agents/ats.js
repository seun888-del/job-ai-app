// Company-sites agent for the extension: the same jobs feed, form filler and Recruitee direct
// submit as the desktop app's Auto-Apply agent (bot/bot_greenhouse.js), run in the user's Chrome.
// Jobs come from the Job-AI feed (Greenhouse, Lever, Recruitee and other company career pages).
// Recruitee sends over plain HTTP. The other sites (Greenhouse, Workable, Lever, Ashby,
// SmartRecruiters) guard Submit with a captcha or bot check: with "Send for me" on the agent
// presses Submit and anything that shows a check waits in Ready to send; with it off they
// all wait there for the user's Fill and open (fillAndOpen below).
import cfg from '../shims/config.js';
import * as store from '../lib/store.js';
import { Page } from '../driver/page.js';
import { SiteAgent, openMinimised, showWindow } from './base.js';

const atsFiller = require('../../../bot/modules/ats_filler');
const recipes = require('../../../bot/modules/ats_recipes');
const httpSubmit = require('../../../bot/modules/ats_http_submit');
const questionAi = require('../../../bot/modules/question_ai');
const llm = require('../shims/llm.js');
const titleMatch = require('../../../bot/modules/title_match');
const jobTypes = require('../../../bot/modules/job_types');

// The user's answers to employer questions, from the Dashboard's "answer once" card.
async function myAnswers() { return Object.values((await store.get('myAnswers')) || {}); }
// Employer questions a job stopped on (text only, at most 8). Address and phone are profile
// details, fixed on Personal Details, so they aren't asked as questions.
// Never asked in Quick check: uploads (the CV, a video, a file) and the cover letter, which Job-AI
// handles itself. A required one of these is a skip reason, not a question for the user.
export const NOT_A_QUESTION = /\b(attach(ed)?|upload)\b|^\s*(resume|r[eé]sum[eé]|cv|curriculum vitae|cover(ing)? letter)\b|(provide|write|include|send) (us )?(a |your )?cover(ing)? letter|in pdf format|^please provide a summary of your (work experience|certificates and qualifications)/i;
function openQuestions(qs) {
  return (qs || []).map((q) => String((q && (q.body || q.title || q.label)) || q || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((t) => t && t.length < 400 && !/^Your (home address and postcode|phone number)$/.test(t) && !NOT_A_QUESTION.test(t)).slice(0, 8);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const BACKEND = 'https://api.tryjobai.com';

const stripHtml = (s) => String(s || '')
  .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&[a-z]+;/gi, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

async function getJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// Auto-appliable company-site jobs for the user's search terms (same feed the app uses).
// Manatal career pages (careers-page.com) need a site permission the user grants once, when they
// press Start (see askExtraSites in dashboard.js). Breezy is covered by the built-in permissions.
export const MANATAL_ORIGINS = ['https://www.careers-page.com/*'];
export async function feedJobs(country) {
  // A job type added in the last 30 minutes goes first, so its jobs come back straight away.
  const terms = jobTypes.feedTitles({ searchTerms: cfg.PRIMARY_SEARCHES || cfg.JOB_SEARCHES || [], jobTypes: cfg.JOB_TYPES || [] }).join(',');
  const sites = ['breezy'];
  if (await chrome.permissions.contains({ origins: MANATAL_ORIGINS }).catch(() => false)) sites.push('manatal');
  // Needs visa sponsorship: jobs at employers on the UK sponsor register come first.
  const url = `${BACKEND}/v1/jobs/candidates?country=${country}&limit=200&sites=${sites.join(',')}` + (terms ? `&terms=${encodeURIComponent(terms)}` : '') + (cfg.APPLICANT.seekSponsorship ? '&sponsor=1' : '');
  const data = await getJson(url, { headers: llm.headers() });
  return (data.jobs || [])
    .filter((j) => j && (j.auto_apply || j.assist) && j.apply_url)
    .map((j) => ({ jobId: 'gh_' + String(j.id || '').split(':').pop(), title: j.title, company: j.company, url: j.apply_url, description: j.description || '', ats: j.source || 'greenhouse', licensedSponsor: j.licensed_sponsor === true, location: j.location_text || '' }))
    .filter((j) => j.jobId !== 'gh_');
}

// Site recipes (buttons, wording, which sites are on) from our server, so a site that changes
// its form is fixed without a new release. Kept for an hour; the last good copy is used when
// the server can't be reached, and the built-in copy when there has never been one.
const RECIPE_TTL = 3600e3;
export async function loadRecipes() {
  const saved = (await store.get('atsRecipes').catch(() => null)) || null;
  if (saved && saved.data && Date.now() - (saved.at || 0) < RECIPE_TTL) { recipes.set(saved.data); return recipes.version(); }
  try {
    // Short wait: if our server is slow the agent carries on with the saved copy, not a stall.
    const r = await fetch(`${BACKEND}/v1/ats-recipes`, { headers: llm.headers(), signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    recipes.set(data);
    await store.set('atsRecipes', { at: Date.now(), data }).catch(() => {});
  } catch (_) {
    recipes.set(saved && saved.data ? saved.data : null);
  }
  return recipes.version();
}

// Tell the backend how a send went, so employers whose form always stops for a human
// (captcha, emailed code) drop out of the feed. Only the job URL and outcome are sent.
function reportOutcome(url, outcome) {
  if (!url || !outcome) return;
  fetch(`${BACKEND}/v1/jobs/outcome`, { method: 'POST', headers: { ...llm.headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ url, outcome }), signal: AbortSignal.timeout(10000) }).catch(() => {});
}

// Greenhouse emailed code, caught by the user's Gmail filter (forwarded to their private
// Job-AI address). Waits up to 2 minutes for a code that arrived after `since`, preferring
// one for this employer. null if Gmail codes aren't set up or nothing came.
export async function waitForGhCode(since, company, ms = 120000) {
  const s = (await store.get('settings')) || {};
  if (!s.ghCodes) return null;
  const want = String(company || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${BACKEND}/v1/gh-codes/latest?since=${since}`, { headers: llm.headers(), signal: AbortSignal.timeout(10000) }).then((x) => x.json());
      const c = r && r.code;
      if (c && c.value) {
        const co = String(c.company || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!co || !want || co.includes(want) || want.includes(co)) return c.value;
      }
    } catch (_) {}
    await sleep(4000);
  }
  return null;
}

// Ashby's board API lists every job with its text; one call per company per run.
const ashbyBoards = new Map();
const pinpointBoards = new Map();
// Job description: the ATS's job API where it has one, otherwise the posting page's text.
// Workable and Ashby pages draw their text with JavaScript, so a plain fetch reads only a
// few words and those jobs were all skipped as having no description.
export async function fetchJD(job) {
  const url = String(job.url);
  const m = url.match(/greenhouse[^/]*\/([^/]+)\/jobs\/(\d+)/i);
  if (m) {
    try { const d = await getJson(`https://boards-api.greenhouse.io/v1/boards/${m[1]}/jobs/${m[2]}`); return stripHtml(d.content).slice(0, 8000); } catch (_) {}
  }
  const wk = url.match(/apply\.workable\.com\/([^/]+)\/j\/([A-Z0-9]+)/i);
  if (wk) {
    try {
      const d = await getJson(`https://apply.workable.com/api/v2/accounts/${wk[1]}/jobs/${wk[2]}`);
      const t = stripHtml([d.description, d.requirements, d.benefits].filter(Boolean).join(' '));
      if (t) return t.slice(0, 8000);
    } catch (_) {}
  }
  const ab = url.match(/jobs\.ashbyhq\.com\/([^/]+)\/([0-9a-f-]{36})/i);
  if (ab) {
    try {
      if (!ashbyBoards.has(ab[1])) ashbyBoards.set(ab[1], getJson(`https://api.ashbyhq.com/posting-api/job-board/${ab[1]}`));
      const d = await ashbyBoards.get(ab[1]);
      const p = ((d && d.jobs) || []).find((x) => x.id === ab[2]);
      if (p && (p.descriptionPlain || p.descriptionHtml)) return String(p.descriptionPlain || stripHtml(p.descriptionHtml)).replace(/\s+/g, ' ').trim().slice(0, 8000);
    } catch (_) { ashbyBoards.delete(ab[1]); }
  }
  // Pinpoint: the page starts with settings, not the advert. Its open postings.json has the advert.
  // Also on an employer's own address (careers.elemis.com/en/postings/<id>), same postings.json.
  const pp = url.match(/^(https:\/\/[a-z0-9.-]+)\/(?:[a-z-]+\/)?postings\/([0-9a-f-]{36})/i);
  if (pp) {
    try {
      if (!pinpointBoards.has(pp[1])) pinpointBoards.set(pp[1], getJson(`${pp[1]}/postings.json`));
      const p = (((await pinpointBoards.get(pp[1])) || {}).data || []).find((x) => x.id === pp[2] || String(x.url || '').includes(pp[2]));
      if (p) {
        const t = stripHtml([p.description, p.key_responsibilities, p.skills_knowledge_expertise, p.benefits].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
        if (t) return t.slice(0, 8000);
      }
    } catch (_) { pinpointBoards.delete(pp[1]); }
  }
  // Recruitee, also on an employer's own address (careers.acturis.com/o/<slug>): the page is
  // mostly styling, so a plain read got no advert. Its open offers API has the full text.
  const rc = url.match(/^(https:\/\/[a-z0-9.-]+)\/o\/([^/?#]+)/i);
  if (rc) {
    try {
      const d = await getJson(`${rc[1]}/api/offers/${rc[2]}`);
      const o = (d && d.offer) || {};
      const t = stripHtml([o.description, o.requirements].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
      if (t.split(' ').length >= 60) return t.slice(0, 8000);
    } catch (_) {}
  }
  try {
    const r = await fetch(job.url, { signal: AbortSignal.timeout(20000) });
    if (r.ok) { const t = stripHtml(await r.text()).slice(0, 8000); if (t.split(/\s+/).length >= 60) return t; }
  } catch (_) {}
  return job.description || '';
}

// Before any CV tailoring: read the form's questions from the site's open data (Greenhouse
// ?questions=true, Ashby's posting API, Workable's form JSON). A job that requires a video or a
// file we don't have is skipped here, not after 4 AI calls. Questions the user's saved answers
// or the yes/no rules settle are handed to the form filler. Nothing else is decided here: a
// question this can't answer is left to the filler, which has many more rules (salary, notice,
// LinkedIn...), so no job is skipped for it. No AI calls. Any problem = no pre-check (null).
// Gap between two forms on the same hiring site (ms, min/max), like a person moving to the next job.
const ATS_GAP = { greenhouse: [45000, 90000], ashby: [45000, 90000], workable: [45000, 75000], lever: [45000, 75000], smartrecruiters: [900000, 1100000] };
const lastSentAt = new Map();

export async function preflightFormQuestions(job, savedAnswers) {
  const url = String(job.url || '');
  const qs = [];
  const media = (label) => ({ ok: false, reason: 'needs_media', questions: [String(label || 'a file upload')] });
  const gh = url.match(/greenhouse[^/]*\/([^/]+)\/jobs\/(\d+)/i);
  const ab = url.match(/jobs\.ashbyhq\.com\/([^/]+)\/([0-9a-f-]{36})/i);
  const wk = url.match(/apply\.workable\.com\/([^/]+)\/j\/([A-Z0-9]+)/i);
  try {
    if (gh) {
      const d = await getJson(`https://boards-api.greenhouse.io/v1/boards/${gh[1]}/jobs/${gh[2]}?questions=true`);
      for (const q of (d.questions || [])) {
        if (!q.required) continue;
        const field = (q.fields || [])[0] || {};
        if (/^(first_name|last_name|email|phone|resume|resume_text|cover_letter|cover_letter_text)$/i.test(field.name || '')) continue;
        if (field.type === 'input_file' && !(q.fields || []).some((f) => f.type !== 'input_file')) return media(q.label);
        qs.push({ body: q.label, kind: /multi_value/.test(field.type || '') ? 'choice' : 'string', options: (field.values || []).map((v) => ({ text: String(v.label || '').trim() })).filter((o) => o.text) });
      }
    } else if (ab) {
      if (!ashbyBoards.has(ab[1])) ashbyBoards.set(ab[1], getJson(`https://api.ashbyhq.com/posting-api/job-board/${ab[1]}`));
      const p = (((await ashbyBoards.get(ab[1])) || {}).jobs || []).find((x) => x.id === ab[2]);
      for (const cf of ((p && p.customFields) || [])) {
        if (!cf.isRequired) continue;
        if (/file/i.test(cf.fieldType || '')) return media(cf.title);
        const opts = (cf.selectableValues || []).map((v) => ({ text: String(v.label || v.value || '').trim() })).filter((o) => o.text);
        qs.push({ body: cf.title, kind: /boolean/i.test(cf.fieldType || '') ? 'boolean' : opts.length ? 'choice' : 'string', options: opts });
      }
    } else if (wk) {
      const sections = await getJson(`https://apply.workable.com/api/v1/jobs/${wk[2]}/form`);
      for (const sec of (Array.isArray(sections) ? sections : [])) {
        for (const f of (sec.fields || [])) {
          if (!f.required || f.omit || f.onlyTrueAllowed || f.type === 'group') continue;
          if (/^(firstname|lastname|email|phone|address|resume|cover_letter|summary|headline|privacy_policy)$/i.test(f.id || '')) continue;
          if (f.type === 'file') return media(f.label || f.id);
          const opts = (f.options || []).map((o) => ({ text: String(o.value || '').trim() })).filter((o) => o.text);
          qs.push({ body: String(f.label || '').replace(/\s+/g, ' ').trim(), kind: f.type === 'boolean' ? 'boolean' : opts.length ? 'choice' : 'string', options: opts });
        }
      }
    } else return null;
  } catch (_) { return null; }
  if (qs.some((q) => /\bvideo\b/i.test(q.body) && /record|upload|submit|link/i.test(q.body))) return media(qs.find((q) => /\bvideo\b/i.test(q.body)).body);
  const prefilled = {};
  for (const q of qs) {
    const saved = questionAi.savedAnswerFor(q, savedAnswers || []);
    if (saved === true || saved === false) prefilled[q.body] = saved ? 'Yes' : 'No';
    else if (saved != null) prefilled[q.body] = saved;
  }
  return { ok: true, questions: qs.length, prefilled };
}

// Employer sites outside the built-in list: Chrome asks the user once per site (optional host
// permission). The agent never stops for it: such jobs wait as 'needs_site' and the Dashboard
// shows one "Allow" button for all of them.
export function siteOrigins(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    const n = /\.(co|org|ac|gov|com|net|ltd|plc)\.(uk|au|nz|za|in)$/.test(h) ? 3 : 2;
    const base = h.split('.').slice(-n).join('.');
    return [`https://${base}/*`, `https://*.${base}/*`];
  } catch (_) { return []; }
}
export async function siteAllowed(url) {
  try { return await chrome.permissions.contains({ origins: [new URL(url).origin + '/*'] }); } catch (_) { return false; }
}

// A bot check or CAPTCHA page instead of the form. The agent never tries to get past these.
async function blocked(page) {
  const t = await page.evaluate(() => (document.body ? document.body.innerText : '').slice(0, 3000)).catch(() => '');
  return /verification required|verify you are (a )?human|are you a robot|unusual activity|captcha/i.test(t);
}
// The profile fields a direct (HTTP) submitter answers questions from.
function applicantFor() {
  const A = cfg.APPLICANT;
  return {
    firstName: A.firstName, lastName: A.lastName, email: A.email, phone: A.phone, country: A.country,
    rightToWorkCountries: A.rightToWorkCountries, requiresSponsorship: A.requiresSponsorship,
    salaryExpectation: A.salaryExpectation, yearsExperience: A.yearsExperience, availability: A.availability,
    location: A.location, address: A.address, drivingLicence: A.drivingLicence, eeoGender: A.eeoGender, linkedin: A.linkedin,
    britishCitizen: A.britishCitizen, ukResidence: A.ukResidence, gcseEngMaths: A.gcseEngMaths, canLift: A.canLift, eeoDisability: A.eeoDisability, convictions: (cfg.TRAC_DETAILS || {}).convictions || "",
  };
}

async function formState(page) {
  return page.evaluate(() => ({
    // Also inside open shadow roots (SmartRecruiters' form is built from web components).
    filled: ((sel) => { const out = [...document.querySelectorAll(sel)]; const walk = (r) => { for (const h of r.querySelectorAll('*')) if (h.shadowRoot) { out.push(...h.shadowRoot.querySelectorAll(sel)); walk(h.shadowRoot); } }; walk(document); return out; })('input[type=text],input[type=email],input[type=tel],input:not([type]),textarea')
      .filter((i) => i.offsetParent && String(i.value || '').trim()).length,
  }));
}

export class AtsAgent extends SiteAgent {
  constructor(opts) { super({ ...opts, source: 'ats', label: 'Company sites' }); this.minWords = 60; this.lazyWindow = true; }

  // Warm-up before the first Start (base.js prepareFirst): direct-send jobs only, stop at the first.
  prepareSearch() { return this.search({ prepare: true }); }

  async search({ more = false, prepare = false } = {}) {
    if (!(cfg.JOB_SEARCHES || []).length) { this.log('Add search terms on the Setup page to find jobs.'); return; }
    // Only the user's own region (the UK/USA/Canada switch), and only titles that fit their terms.
    await loadRecipes().catch(() => {});
    // Once (0.5.149): jobs skipped in the last 30 days because of a question, or a Manatal refusal,
    // are checked again. Job-AI now answers far more questions, so many of them can go out.
    const st0 = (await store.get('settings')) || {};
    if (!st0.questionRecheck149 && !prepare) {
      const since = Date.now() - 30 * 864e5;
      const again = (x) => x.source === this.source && x.status === 'skipped' && Date.parse(x.updatedAt || x.createdAt || 0) >= since
        && /^Asks a question your details can't answer|^Skipped: It asked a question|^Skipped: manatal did not accept/i.test(String(x.reason || ''));
      const n = await store.removeJobs(again).catch(() => 0);
      await store.patch('settings', { questionRecheck149: new Date().toISOString() });
      if (n) this.log(`Checking ${n} job(s) again that were skipped for a question. Job-AI can now answer more of them.`);
    }
    const countries = [cfg.APPLICANT.country === 'United States' ? 'US' : cfg.APPLICANT.country === 'Canada' ? 'CA' : 'GB'];
    const matchers = titleMatch.compile(cfg.JOB_SEARCHES);
    let jobs = [];
    for (const c of countries) {
      try { jobs = jobs.concat(await feedJobs(c)); } catch (e) { this.log(`Jobs feed unavailable (${e.message}).`); }
    }
    const found = jobs.length;
    jobs = jobs.filter((j) => titleMatch.titleMatches(j.title, matchers));
    // Quick results first: jobs that send straight to the employer (no form page to load, no
    // human check) are checked before the rest, so the first application goes out in minutes.
    const direct = (j) => !!(httpSubmit.httpSubmitterFor(atsFiller.detectATS(j.url)) || httpSubmit.httpSubmitterFor(j.ats));
    // A job type the user has just added: its jobs are checked first (before the 50 are picked).
    if ((cfg.JOB_TYPES || []).some((jt) => jobTypes.isFresh(jt))) {
      const isNew = (j) => jobTypes.isFresh(jobTypes.typeFor(j.title, { searchTerms: cfg.PRIMARY_SEARCHES || [], jobTypes: cfg.JOB_TYPES || [] }));
      jobs = jobs.filter(isNew).concat(jobs.filter((j) => !isNew(j)));
    }
    jobs = prepare ? jobs.filter(direct).slice(0, 50) : jobs.filter(direct).concat(jobs.filter((j) => !direct(j))).slice(0, 50);
    // Jobs the Recruiter agent found on the UK government job site that apply on a hiring site
    // this agent can fill. Already title-matched there. Up to 20 a round, oldest first.
    const handoff = (await store.get('atsHandoff').catch(() => null)) || [];
    const left = [];
    for (const h of handoff) if (!(await store.hasJob(h.jobId)) && Date.now() - (h.at || 0) < 30 * 864e5) left.push(h);
    if (left.length !== handoff.length) await store.set('atsHandoff', left);
    if (!prepare && left.length) {
      const ids = new Set(jobs.map((j) => j.jobId));
      jobs = jobs.concat(left.filter((h) => !ids.has(h.jobId)).slice(0, 20).map(({ at, ...h }) => h));
    }
    if (!more && !prepare) this.log(`${found} company-site job(s) in the feed, ${jobs.length} match your job titles.`);
    let fresh = 0;
    for (const job of jobs) if (!(await store.hasJob(job.jobId))) fresh++;
    // The feed gets new jobs every few hours, so a quick re-check often has nothing new.
    if (jobs.length && !fresh && !more && !prepare) this.log('All of them were checked before. New jobs are added every few hours; more job titles find more.');
    const why = {}; let checked = 0, queued = 0;
    const skip = (r) => { why[r] = (why[r] || 0) + 1; };
    for (const job of jobs) {
      if (!this.running) break;
      if (await store.hasJob(job.jobId)) continue;
      checked++;
      const ats = atsFiller.detectATS(job.url);
      // Sites that need an account, or that we've switched off from the server (SmartRecruiters
      // shows a puzzle after a few automated visits), are left out.
      const off = recipes.offReason(ats);
      if (off) { skip(off); continue; }
      // A required video or file upload can never go out unattended: skip before any CV tailoring.
      if (await httpSubmit.recruiteeNeedsMedia(job.url)) { skip('ask for a video or file'); await store.addJob({ ...job, source: this.source, status: 'skipped', reason: 'Asks for a video or file upload' }); continue; }
      // Direct-send jobs: answer the employer's required questions now, from the user's CV, before
      // any AI is spent tailoring. One that can't be answered is skipped here instead of after
      // 4 AI calls. The answers are cached, so sending later doesn't ask the AI again.
      const httpFn = httpSubmit.httpSubmitterFor(ats) || httpSubmit.httpSubmitterFor(job.ats);
      if (!httpFn && !(await siteAllowed(job.url))) {
        skip('waiting for you to allow a new site');
        await store.addJob({ ...job, source: this.source, status: 'needs_site', site: new URL(job.url).hostname, reason: 'Waiting for you to allow this employer site' });
        continue;
      }
      if (!httpFn) {
        const pre = await preflightFormQuestions(job, await myAnswers()).catch(() => null);
        if (pre && pre.reason === 'needs_media') { skip('ask for a video or file'); await store.addJob({ ...job, source: this.source, status: 'skipped', reason: 'Asks for a video or file upload' }); continue; }
        if (pre && pre.prefilled && Object.keys(pre.prefilled).length) job._prefilledAnswers = pre.prefilled;
      }
      if (httpFn) {
        const cvText = ((await store.get('cv')) || {}).text || '';
        const pre = await httpFn({ url: job.url, dryRun: true, applicant: applicantFor(), ask: questionAi.recruiteeAsk(job, cvText, await myAnswers()) }).catch(() => null);
        if (pre && pre.reason === 'closed') { skip('closed'); await store.addJob({ ...job, source: this.source, status: 'skipped', reason: 'Job closed' }); continue; }
        if (pre && pre.reason === 'needs_media') { skip('ask for a video or file'); await store.addJob({ ...job, source: this.source, status: 'skipped', reason: 'Asks for a video or file upload' }); continue; }
        if (pre && pre.reason === 'needs_form') { skip('use its own work history form'); await store.addJob({ ...job, source: this.source, status: 'skipped', reason: 'Uses its own work history form' }); continue; }
        // The questions are kept so the Dashboard can ask the user once and check these jobs again.
        if (pre && pre.reason === 'needs_you') { skip("ask a question your details can't answer"); await store.addJob({ ...job, source: this.source, status: 'skipped', reason: "Asks a question your details can't answer", questions: openQuestions(pre.questions) }); continue; }
      }
      const description = await fetchJD(job);
      await this.queueIfWanted(job, { ...job, description });
      const saved = (await store.jobs()).find((j) => j.jobId === job.jobId);
      if (saved && saved.status === 'skipped') skip(String(saved.reason || 'other').toLowerCase());
      else if (saved && saved.status === 'pending') queued++;
      else if (!saved) skip('blocked title or company');
      // Send as soon as there is something to send: the first good job goes out on its own (the
      // user sees a result in minutes), then the search carries on from here (base.js start
      // loop) 6 at a time.
      if (queued >= (more ? 6 : 1)) { if (prepare) { this.log(`Getting an application ready: ${job.title} @ ${job.company}. Press Start applying to send it.`); break; } if (!more) this.log('Sending this one first, then checking the rest.'); this.cutShort = true; break; }
      await sleep(800);
    }
    if (checked) {
      const reasons = Object.entries(why).map(([r, n]) => `${n} ${r}`).join(', ');
      this.log(`Checked ${checked} new job(s): ${queued} sent for CV matching` + (reasons ? `, skipped ${reasons}.` : '.'));
    }
  }

  // "Send for me" switch on the Company sites card. On by default.
  async submitOn() { const st = (await store.get('settings')) || {}; return !(st.autoSubmit && st.autoSubmit.ats === false); }

  // A job that can't go out without a person (a human check, an emailed code, a question the
  // profile can't answer). With Send for me on (the default) it is skipped quietly and the agent
  // moves on, so the user only ever sees applications that went out. With it off, the user asked
  // to check each one, so it waits under Ready to send with Fill and open.
  async park(job, why, kind = 'form', { hold = false } = {}) {
    const st = (await store.get('settings')) || {};
    // "Fully automatic": skip it. "Bring me the hard ones" or "Check every application": it waits.
    let skip = (await this.submitOn()) && !st.hardOnes;
    // A question only the user can answer, with their phone linked to Job-AI: keep the filled
    // form and send the questions to the phone instead of skipping (answered there, then sent).
    let phoneQs = null;
    if (kind === 'question' && hold && globalThis.__jobaiPhone && this.page && !this.page.isClosed()) {
      phoneQs = await atsFiller.listOpenQuestions(this.page).catch(() => []);
      if (phoneQs.length && phoneQs.length <= 8) skip = false; else phoneQs = null;
    }
    outcome(job, (skip ? 'skip_' : 'wait_') + kind);
    if (skip) {
      await store.updateJob(job.jobId, { status: 'skipped', reason: 'Skipped: ' + (why || 'needs a person to send it.') });
      this.log(`Skipped, moving on: ${job.title} @ ${job.company}${why ? ' (' + why.replace(/\.$/, '') + ')' : ''}`);
    } else {
      // The form is already filled in this tab: keep it, so Open shows it ready for the last step.
      const heldTabId = hold ? await this.holdTab() : null;
      // Phone questions need the kept tab; without one the job is skipped as before.
      if (phoneQs && !heldTabId && (await this.submitOn()) && !st.hardOnes) {
        await store.updateJob(job.jobId, { status: 'skipped', reason: 'Skipped: ' + (why || 'needs a person to send it.') });
        this.onChange();
        return 'ready';
      }
      await store.updateJob(job.jobId, { status: 'ready', waitKind: kind, heldTabId, phoneQs: heldTabId ? phoneQs : null, heldAt: new Date().toISOString(),
        reason: (why ? why + ' ' : '') + (heldTabId && phoneQs ? 'Answer it on your phone, or press Open here.' : heldTabId ? HELD : READY) });
      this.log(`Ready for you to send: ${job.title} @ ${job.company}${why ? ' (' + why.replace(/\.$/, '') + ')' : ''}`);
    }
    this.onChange();
    return 'ready';
  }

  // Hand the agent's filled tab over to the "Ready to send" window and give the agent a fresh
  // one. Chrome must not discard it, or the filled form is lost. Capped so tabs don't pile up.
  async holdTab() {
    const page = this.page;
    if (!page || page.isClosed()) return null;
    const live = [];
    for (const j of await store.byStatus('ready', this.source)) {
      if (j.heldTabId && (await chrome.tabs.get(j.heldTabId).catch(() => null))) live.push(j.heldTabId);
    }
    if (live.length >= MAX_HELD) return null;
    try {
      const win = live.length ? (await chrome.tabs.get(live[0])).windowId : null;
      if (win) await chrome.tabs.move(page.tabId, { windowId: win, index: -1 });
      else await openMinimised({ tabId: page.tabId }, 'held');
      await chrome.tabs.update(page.tabId, { autoDiscardable: false }).catch(() => {});
      page._cleanup();
      this.page = null;
      return page.tabId;
    } catch (_) { return null; }
  }

  // Jobs sent over HTTP (Recruitee) open no page and go to a different employer each time,
  // so the next one can go after a short pause instead of the 8 to 15 seconds a form needs.
  pauseAfter(job) {
    const direct = httpSubmit.httpSubmitterFor(atsFiller.detectATS(job.url)) || httpSubmit.httpSubmitterFor(job.ats);
    return direct ? 1500 + Math.random() * 1000 : super.pauseAfter(job);
  }

  async apply(job) {
    const ats = atsFiller.detectATS(job.url);
    const httpFn = httpSubmit.httpSubmitterFor(ats) || httpSubmit.httpSubmitterFor(job.ats);
    if (httpFn && ats === 'aptrack') {
      // Recruitment agencies: at most 2 applications to the same agency a week, the same role
      // (posted for several towns) only once, and at least 3 minutes between two of them.
      const agency = same(job.company), role = same(job.title).replace(/\s+(in|at|near|based in)\s+.*$/, '');
      const week = Date.now() - 7 * 864e5;
      const sent = (await store.jobs()).filter((x) => x.jobId !== job.jobId && x.status === 'applied' && atsFiller.detectATS(x.url) === 'aptrack' && same(x.company) === agency);
      if (sent.some((x) => same(x.title).replace(/\s+(in|at|near|based in)\s+.*$/, '') === role)) return 'Already applied to this role at this agency';
      if (sent.filter((x) => Date.parse(x.appliedAt || x.updatedAt || 0) >= week).length >= 2) return 'Applied to this agency twice this week';
      const since = Date.now() - (lastSentAt.get('aptrack') || 0);
      if (since < 180000) { const w = 180000 - since + Math.random() * 120000; this.log(`Pausing ${Math.round(w / 1000)}s before the next agency application`); await store.set('pace', { at: Date.now() + w }).catch(() => {}); await sleep(w); }
      lastSentAt.set('aptrack', Date.now());
    }
    if (httpFn) {
      const given = []; const ask0 = questionAi.recruiteeAsk(job, job.cvText, await myAnswers());
      const ask = async (q) => { const a = await ask0(q); if (a != null && a !== '' && q && q.body) given.push({ q: String(q.body).slice(0, 200), a: Array.isArray(a) ? a.join(', ') : String(a === true ? 'Yes' : a === false ? 'No' : a).slice(0, 600) }); return a; };
      const r = await httpFn({ url: job.url, cvPath: job.cvPath, coverLetter: job.coverLetter || '', dryRun: false, applicant: applicantFor(), ask });
      if (r.submitted) { await store.updateJob(job.jobId, { answersSent: given.slice(0, 40), proof: { at: new Date().toISOString(), site: ats, text: `${String(ats || job.ats || 'The site').replace(/^./, (c) => c.toUpperCase())} accepted the application directly${r.status ? ` (reply ${r.status})` : ''}.` } }).catch(() => {}); return true; }
      // Advert taken down since it was found.
      if (r.reason === 'closed') return 'Job closed';
      // A required question the profile can't answer: never guess, hand it over.
      if (r.reason === 'needs_media') return 'Asks for a video or file upload';
      if (r.reason === 'needs_form') return 'Uses its own work history form';
      if (r.reason === 'needs_you') { await store.updateJob(job.jobId, { questions: openQuestions(r.questions) }); return this.park(job, 'It asked a question your details can\'t answer.', 'question'); }
      // An employer with Pinpoint's captcha switched on: its form goes through the normal filler below.
      // A captcha switched on, or the CV storage not allowed yet (site permission): the normal filler below.
      if (r.reason === 'unconfirmed') return { error: 'Sent, but the site showed no thank-you page. Check your email for a reply.' };
      if (r.reason === 'needs_account') return 'Needs a site account';
      if (r.reason !== 'captcha' && r.reason !== 'cv_upload_failed') return { error: `${ats} did not accept the application (${r.reason}${r.status ? ' ' + r.status : ''})` };
    }
    if (!(await siteAllowed(job.url))) {
      await store.updateJob(job.jobId, { status: 'needs_site', site: new URL(job.url).hostname, reason: 'Waiting for you to allow this employer site' });
      this.log(`Waiting for you to allow ${new URL(job.url).hostname}: ${job.title} @ ${job.company}`);
      return 'ready';
    }
    // The user's saved answers ("answer once") go to the form filler too, not only direct sends.
    job.savedAnswers = await myAnswers();
    if (!(await this.submitOn())) {
      await this.ensurePage();
      await this.page.goto(atsFiller.formUrl(job.url));
      await sleep(1500 + Math.random() * 1500);
      if (await blocked(this.page)) return this.park(job, 'The site asked for a human check.', 'review');
      let filled = 0;
      try {
        await atsFiller.fillExternalForm(this.page, job, job.cvPath, ats, { submit: false });
        filled = (await formState(this.page).catch(() => ({ filled: 0 }))).filled;
      } catch (_) {}
      return this.park(job, '', 'review', { hold: filled >= 2 });
    }
    // Human pace between sends: never two forms on the same hiring site back to back.
    const gap = (ATS_GAP[ats] || [15000, 25000]); const since = Date.now() - (lastSentAt.get(ats) || 0);
    if (since < gap[0]) { const w = gap[0] - since + Math.random() * (gap[1] - gap[0]); this.log(`Pausing ${Math.round(w / 1000)}s before the next ${ats} form`); await store.set('pace', { at: Date.now() + w }).catch(() => {}); await sleep(w); }
    lastSentAt.set(ats, Date.now());
    await this.ensurePage();
    await this.page.goto(atsFiller.formUrl(job.url));
    await sleep(1500 + Math.random() * 1500);
    if (await blocked(this.page)) { reportOutcome(job.url, 'captcha'); return this.park(job, 'The site asked for a human check.', 'captcha'); }
    const formAt = Date.now() - 60000;
    await store.updateJob(job.jobId, { step: 'Filling in the form' }).catch(() => {});
    let r = await atsFiller.fillExternalForm(this.page, job, job.cvPath, ats, { submit: true });
    // Greenhouse emailed a code: if the user's Gmail filter is set up, it arrives here in seconds.
    if (r !== true && atsFiller.lastSubmitOutcome() === 'email_code') {
      this.log(`Waiting for the emailed code: ${job.title} @ ${job.company}`);
      const code = await waitForGhCode(formAt, job.company);
      if (code) {
        const ok = await atsFiller.submitEmailCode(this.page, code).catch(() => false);
        this.log(ok ? `Entered the emailed code. Sent: ${job.title} @ ${job.company}` : `The emailed code was not accepted: ${job.title} @ ${job.company}`);
        if (ok) r = true;
      }
    }
    const stop = r === true ? null : atsFiller.lastFailureDetail();
    if (stop) this.log(`Form stopped (${ats}, step ${stop.step}): still blank: ${(stop.fields || []).join('; ').slice(0, 200)}`);
    reportOutcome(job.url, r === true ? 'sent' : atsFiller.lastSubmitOutcome());
    if (r === true) {
      // Proof it went: when, where, and the employer's own confirmation words.
      const seen = await this.page.evaluate(() => ({ url: location.href, text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 400) })).catch(() => ({}));
      await store.updateJob(job.jobId, { step: '', answersSent: atsFiller.lastAnswers(), proof: { at: new Date().toISOString(), site: ats, url: seen.url || '', text: seen.text || '' } }).catch(() => {});
      return true;
    }
    const why = { check_first: 'The site asked for a human check before showing the form.', captcha: 'The site asked for a human check.', email_code: 'The site wanted a code from your email.', validation: "It asked a question your details can't answer.", empty: "It asked a question your details can't answer.", unconfirmed: "May not have gone through. The site didn't confirm it, so it won't be sent again." }[atsFiller.lastSubmitOutcome()] || "The form couldn't be finished.";
    const kind = { check_first: 'check_first', captcha: 'captcha', email_code: 'email_code', validation: 'question', empty: 'question', unconfirmed: 'unconfirmed' }[atsFiller.lastSubmitOutcome()] || 'form';
    // Unconfirmed sends are done; everything else stopped on a filled form worth keeping.
    return this.park(job, why, kind, { hold: kind !== 'unconfirmed' });
  }

  async record(job, r) {
    if (r === 'ready') return;
    if (r === true) outcome(job, 'sent');
    if ((r && r.error) || r === false || r === undefined) {
      outcome(job, r && r.error ? 'skip_refused' : 'skip_form');
      const why = r && r.error ? String(r.error).slice(0, 120) : "the form couldn't be finished";
      await store.updateJob(job.jobId, { status: 'skipped', reason: 'Skipped: ' + why });
      this.log(`Skipped, moving on: ${job.title} @ ${job.company} (${why})`);
      return;
    }
    return super.record(job, r);
  }
}

const READY = 'Ready for you: press Fill and open, check it, then Submit.';
const HELD = 'Filled in. Press Open, do the last step, then Submit.';
const MAX_HELD = 8;
// What's left for the user on a kept tab.
const LAST_STEP = {
  captcha: 'Already filled in. Pass the check on the page, then press Submit.',
  check_first: 'Pass the check on the page. Job-AI then fills in the form for you to check and send.',
  email_code: 'Already filled in. Type the code from your email, then press Submit.',
  question: 'Already filled in. Answer the highlighted question, then press Submit.',
  form: 'Already filled in. Finish anything highlighted, then press Submit.',
  review: 'Already filled in. Check it, then press Submit.',
};
// Close a kept tab once its job is sent or skipped.
export function releaseHeld(job) {
  if (job && job.heldTabId) chrome.tabs.remove(job.heldTabId).catch(() => {});
}
// The user answered a held job's questions on their phone: fill them in the kept tab and send.
export async function answerHeld(jobId, answers, onChange = () => {}) {
  const job = (await store.jobs()).find((j) => j.jobId === jobId && j.status === 'ready' && j.phoneQs);
  if (!job) return { ok: false, message: 'That application is no longer waiting.' };
  const kept = job.heldTabId ? await chrome.tabs.get(job.heldTabId).catch(() => null) : null;
  if (!kept) {
    await store.updateJob(jobId, { status: 'skipped', phoneQs: null, reason: 'Skipped: the form was closed before it could be sent.' });
    onChange();
    return { ok: false, message: 'The form was closed on your computer, so this job was skipped.' };
  }
  const tab = new Page(kept.id, kept.windowId);
  const r = await atsFiller.answerQuestions(tab, job.phoneQs, answers || {}, atsFiller.detectATS(job.url) || job.ats);
  outcome(job, r.ok ? 'sent' : 'skip_question');
  if (r.ok) {
    await store.updateJob(jobId, { status: 'applied', appliedAt: new Date().toISOString(), phoneQs: null, reason: 'Sent with your answers' });
    store.log(`✓ Sent with your answers: ${job.title} @ ${job.company}`);
    releaseHeld(job);
    onChange();
    return { ok: true };
  }
  if (r.reason === 'missing') return { ok: false, message: 'The form still has a question left blank. Open it on your computer to finish.' };
  const why = { captcha: 'The site asked for a human check. Open it on your computer to finish.', email_code: 'The site emailed you a code. Enter it in Needs you.', validation: 'The site did not accept an answer. Open it on your computer to check.' }[r.reason] || 'The site did not confirm it. Open it on your computer to check.';
  await store.updateJob(jobId, { phoneQs: null, reason: why });
  onChange();
  return { ok: false, message: why };
}
export async function skipHeld(jobId, why = 'Skipped on your phone.', onChange = () => {}) {
  const job = (await store.jobs()).find((j) => j.jobId === jobId && j.status === 'ready');
  if (!job) return { ok: true };
  await store.updateJob(jobId, { status: 'skipped', phoneQs: null, reason: 'Skipped: ' + why });
  releaseHeld(job);
  onChange();
  return { ok: true };
}

// One anonymous count per finished job (see __jobaiOutcome in dashboard.js).
function outcome(job, kind) {
  if (globalThis.__jobaiOutcome) globalThis.__jobaiOutcome(atsFiller.detectATS(job.url) || job.ats || '', kind);
}
// Confirmation text the sites show after a real submission.
const SENT_RE = /application (has been )?(received|submitted|sent)|thank you for (applying|your application|your interest)|thanks for applying|successfully (applied|submitted)|we('| ha)ve received your application|application complete/i;

// Fill and open: fill one waiting job in a tab the user can see and leave Submit to them.
// Watches the tab and marks the job applied when the site confirms; closing the tab leaves
// it in the list. Never presses Submit.
// The site showed a human check instead of the form. The user passes it themselves (Job-AI never
// does); once it has gone and the form is there, fill it in. Nothing is sent: the user presses Submit.
async function fillAfterCheck(tab, job, ats, onChange) {
  const until = Date.now() + 10 * 60 * 1000;
  while (Date.now() < until && !tab.isClosed()) {
    await sleep(2000);
    if (await atsFiller.humanCheckShown(tab).catch(() => true)) continue;
    await sleep(2000); // let the form draw
    try {
      await atsFiller.fillExternalForm(tab, job, job.cvPath, ats, { submit: false });
      const n = (await formState(tab).catch(() => ({ filled: 0 }))).filled;
      store.log(n >= 2 ? `Filled after the check: ${job.title} @ ${job.company}. Check it, then press Submit.` : `Couldn't fill ${job.title} @ ${job.company} after the check. Fill it in on the page, then press Submit.`);
      await store.updateJob(job.jobId, { waitKind: 'review', reason: n >= 2 ? 'Already filled in. Check it, then press Submit.' : 'Fill it in on the page, then press Submit.' });
    } catch (_) {}
    onChange();
    return;
  }
}

export async function fillAndOpen(jobId, onChange = () => {}) {
  const job = (await store.jobs()).find((j) => j.jobId === jobId && j.status === 'ready');
  if (!job) return { ok: false, message: 'That application is no longer waiting.' };
  const ats = atsFiller.detectATS(job.url);
  const kept = job.heldTabId ? await chrome.tabs.get(job.heldTabId).catch(() => null) : null;
  let tab, note = 'Filled. Check the form, pass any check, then press Submit.';
  if (kept) {
    tab = new Page(kept.id, kept.windowId);
    await showWindow(kept.windowId);
    await chrome.tabs.update(kept.id, { active: true });
    note = LAST_STEP[job.waitKind] || LAST_STEP.form;
  } else {
    tab = await Page.open(atsFiller.formUrl(job.url), { active: true });
    await sleep(2500);
  }
  let waitForCheck = kept && job.waitKind === 'check_first';
  if (!kept) try {
    if (await blocked(tab) || await atsFiller.humanCheckShown(tab).catch(() => false)) { waitForCheck = true; note = LAST_STEP.check_first; }
    else {
      await atsFiller.fillExternalForm(tab, job, job.cvPath, ats, { submit: false });
      const filled = await formState(tab).catch(() => ({ filled: 0 }));
      if (filled.filled < 2) note = "Couldn't fill this form. Press Apply on the page, fill it in, then press Submit.";
    }
  } catch (_) { note = "Couldn't fill everything. Finish it on the page, then press Submit."; }
  store.log('⚠ ' + note);
  if (waitForCheck) fillAfterCheck(tab, job, ats, onChange);
  const pageState = () => tab.evaluate(() => ({
    url: location.href,
    text: (document.body ? document.body.innerText : '').slice(0, 20000),
    submit: [...document.querySelectorAll('button, input[type="submit"]')].some((b) => (b.offsetParent || b.getClientRects().length) && /submit|send application|apply/i.test(b.innerText || b.value || '')),
  }));
  const before = await pageState().catch(() => ({ text: '', submit: true }));
  const hadText = SENT_RE.test(before.text);
  // Sent = a confirmation URL, or confirmation text that wasn't on the form before (an advert
  // can say "thank you for your interest") or that shows once the Submit button has gone.
  (async () => {
    const until = Date.now() + 30 * 60 * 1000;
    // What the user typed or picked themselves, kept so the next form with the same question
    // is answered for them ("answer once"). Personal details and long texts are left out.
    let learned = {};
    while (Date.now() < until && !tab.isClosed()) {
      await sleep(2000);
      const snap = await tab.evaluate(() => {
        const out = {};
        const qOf = (el) => {
          // A choice's own label is the option ("Yes"); the question is on its group.
          if (el.type === 'radio') {
            const g = el.closest('fieldset, [role="radiogroup"], [data-ui], [class*="field" i], [class*="question" i]');
            let gq = g && ((g.querySelector('legend, [id$="_label"], label:not(:has(input))') || {}).innerText || g.getAttribute('aria-label') || '');
            if (!gq && g && g.parentElement) gq = ((g.parentElement.querySelector('legend, label:not(:has(input))')) || {}).innerText || '';
            return String(gq || '').replace(/\s+/g, ' ').replace(/\s*[*✱]\s*$/, '').trim();
          }
          const lab = (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) || el.closest('label');
          const wrap = el.closest('fieldset, [class*="field" i], [class*="question" i]');
          const t = (lab && lab.innerText) || el.getAttribute('aria-label') || (wrap && (wrap.querySelector('legend, label') || {}).innerText) || '';
          return t.replace(/\s+/g, ' ').replace(/\s*[*✱]\s*$/, '').trim();
        };
        const PII = /name|e-?mail|phone|mobile|address|street|post ?code|zip|city|linkedin|website|portfolio|github|password|date of birth|national insurance|ssn|social security|cover letter|resume|\bcv\b/i;
        for (const el of document.querySelectorAll('input[type="text"], input[type="number"], input:not([type]), textarea, select, input[type="radio"]:checked')) {
          if (!el.offsetParent && el.type !== 'radio') continue;
          const q = qOf(el); if (!q || q.length > 200 || PII.test(q)) continue;
          const v = el.tagName === 'SELECT' ? ((el.options[el.selectedIndex] || {}).text || '').trim() : el.type === 'radio' ? ((el.closest('label') || {}).innerText || el.value || '').trim() : String(el.value || '').trim();
          if (!v || v.length > 200 || /^(select|choose|please select)/i.test(v) || q.length < 8 || q.toLowerCase() === v.toLowerCase()) continue;
          out[q] = v;
        }
        return out;
      }).catch(() => null);
      if (snap && Object.keys(snap).length) learned = snap;
      const st = await pageState().catch(() => null);
      if (!st) continue;
      if (/\/confirmation|\/thank[-_]?you|\/success/i.test(st.url) || (SENT_RE.test(st.text) && (!hadText || !st.submit))) {
        try {
          const mine = (await store.get('myAnswers')) || {};
          const have = new Set(Object.values(mine).map((x) => questionAi.normQuestion(x && x.q)));
          const add = {};
          for (const [q, a] of Object.entries(learned)) { const k = questionAi.normQuestion(q); if (k && !have.has(k) && !questionAi.isSensitiveQuestion(q)) add['learned_' + k.slice(0, 60)] = { q, a, at: new Date().toISOString(), learned: true }; }
          if (Object.keys(add).length) { await store.set('myAnswers', { ...mine, ...add }); store.log(`Saved ${Object.keys(add).length} of your answers for next time.`); }
        } catch (_) {}
        await store.updateJob(job.jobId, { status: 'applied', appliedAt: new Date().toISOString(), reason: 'Sent by you' });
        store.log(`✓ Sent: ${job.title} @ ${job.company}`);
        onChange();
        return;
      }
    }
  })();
  return { ok: true, message: note };
}
