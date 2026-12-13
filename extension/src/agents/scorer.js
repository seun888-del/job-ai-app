// Scorer for Reed, LinkedIn and company-site jobs (the NHS agent checks its own jobs). Same
// steps as the desktop app's bot_scorer.js, using the SAME shared modules:
//   pre-filter -> relevance check -> keyword score (+ addendum) -> tailored CV PDF -> cover letter.
// The tailored PDF is written to the in-browser file store and uploaded by the apply agents.
import cfg from '../shims/config.js';
import * as store from '../lib/store.js';

const cvScorer = require('../../../bot/modules/cv_scorer');
const { cleanText } = require('../../../bot/modules/cv_cleaner');
const { parseCV } = require('../../../bot/modules/cv_parser');
const { tailorStructured, structuredText } = require('../../../bot/modules/cv_tailor_structured');
const { writePDF, writeStructuredPDF, writeFittedPDF, buildPaths } = require('../../../bot/modules/cv_pdf_writer');
const { generateCoverLetter } = require('../../../bot/modules/cover_letter');
const { isRelevantRole } = require('../../../bot/modules/relevance_gate');
const { writeFederalPDF } = require('../../../bot/modules/federal_resume');
const { widerLevel } = require('../../../bot/modules/federal_jd');
const jobTypes = require('../../../bot/modules/job_types');
const { isEntryJob, transferableCheck } = require('../../../bot/modules/transferable');

const BOOST_TARGET = 85;

function boostCVText(cvText, keywords) {
  const valid = keywords.filter((k) => k && k.length >= 2 && k.length <= 60 && !k.includes('?') && !k.includes('|'));
  if (!valid.length) return cvText;
  const add = '\nAdditional Skills & Competencies: ' + valid.join(', ');
  const i = cvText.toLowerCase().indexOf('references available on request');
  return i > 0 ? cvText.slice(0, i).trimEnd() + add + '\n\n' + cvText.slice(i) : cvText.trimEnd() + add;
}

function preFilter(job) {
  const move = cfg.moveCheck(job);
  if (move) return move;
  const { openToLowerLevel, employmentType = [], salaryExpectation, country } = cfg.APPLICANT;
  // A career track can have its own level (a move into a new field usually starts at entry level).
  const track = job.source === 'usajobs' ? null : jobTypes.typeFor(String(job.title || '').split('\n')[0].trim(), { searchTerms: cfg.PRIMARY_SEARCHES || [], jobTypes: cfg.JOB_TYPES || [] });
  const experienceLevel = (track && track.level) || cfg.APPLICANT.experienceLevel;
  const title = (job.title || '').toLowerCase();
  const desc = String(job.description || '').slice(0, 1500);
  if (experienceLevel) {
    const senior = /\b(senior|lead|principal|head of|director|vp|vice president|chief|cto|ceo|coo|staff engineer)\b/i.test(title);
    const junior = /\b(junior|entry.?level|graduate|trainee|apprentice|intern)\b/i.test(title);
    if (['entry', 'junior'].includes(experienceLevel) && senior) return `Senior-level role (you target ${experienceLevel})`;
    if (!openToLowerLevel && ['senior', 'lead', 'director', 'executive'].includes(experienceLevel) && junior) return `Junior-level role (you target ${experienceLevel})`;
  }
  if (employmentType.length) {
    const ctxt = (title + ' ' + desc.slice(0, 500)).toLowerCase();
    const permanent = /\bpermanent\b/.test(ctxt);
    const contract = !permanent && /\b(fixed[- ]?term|\bftc\b|temporary|secondment|locum|day rate|freelance|outside ir35|inside ir35|\d{1,2}[- ]month(?:s)?(?:\s+(?:contract|fixed[- ]?term|ftc)))\b/i.test(ctxt);
    const partTime = /\bpart.?time\b/i.test(title + ' ' + desc.slice(0, 300));
    if (contract && !employmentType.includes('contract')) return 'Contract role (you target permanent)';
    if (partTime && !employmentType.includes('part_time')) return 'Part-time role (you target full-time)';
  }
  const min = parseInt(String(salaryExpectation || '').replace(/[^0-9]/g, ''), 10);
  if (min >= 15000) {
    const re = country === 'United States' ? /\$(\d[\d,]+)/g : /£(\d[\d,]+)/g;
    const found = [...desc.matchAll(re)].map((m) => parseInt(m[1].replace(/,/g, ''), 10)).filter((s) => s >= 15000 && s <= 500000);
    if (found.length && Math.max(...found) < min * 0.85) return 'Below your salary expectation';
  }
  return '';
}

// Every CV the user added (several, like the app), or the single one older versions kept.
async function allCvs() {
  const list = await store.get('cvs');
  if (Array.isArray(list) && list.some((c) => c && c.text)) return list.filter((c) => c && c.text);
  const cv = await store.get('cv');
  return cv && cv.text ? [cv] : [];
}

// "What we changed" on each application: the summary and up to 3 work bullets, before and after
// tailoring. Only real rewrites of the person's own lines are shown.
// A real rewording, not just a full stop or UK spelling ("prioritizing" to "prioritising"):
// at least 3 words added or removed.
function realEdit(a, b) {
  const toks = (x) => String(x || '').toLowerCase().replace(/iz(e|es|ed|ing|ation|ations)\b/g, 'is$1').replace(/yz(e|es|ed|ing)\b/g, 'ys$1').split(/[^a-z0-9%£$]+/).filter(Boolean);
  const count = (arr) => arr.reduce((m, w) => m.set(w, (m.get(w) || 0) + 1), new Map());
  const A = count(toks(a)), B = count(toks(b));
  let diff = 0;
  for (const w of new Set([...A.keys(), ...B.keys()])) diff += Math.abs((A.get(w) || 0) - (B.get(w) || 0));
  return diff >= 3;
}
function whatChanged(base, t) {
  const norm = (x) => String(x || '').replace(/\s+/g, ' ').trim();
  const before = norm(base.profile), after = norm(t.profile);
  const bullets = [];
  (t.experience || []).forEach((role, i) => {
    // Tailoring picks and reorders bullets, so each one is paired with the original it came from
    // (most words in common), never by position.
    const words = (x) => new Set(norm(x).toLowerCase().split(/[^a-z0-9%£$]+/).filter((w) => w.length > 2));
    const src = ((base.experience || []).find((r) => norm(r.title) === norm(role.title) && norm(r.company) === norm(role.company)) || (base.experience || [])[i] || {}).bullets || [];
    (role.bullets || []).forEach((b) => {
      const n = norm(b), nw = words(b); if (!n || bullets.length >= 3) return;
      let best = '', sim = 0;
      for (const o of src) { const ow = words(o); const inter = [...nw].filter((w) => ow.has(w)).length; const j = inter / (new Set([...nw, ...ow]).size || 1); if (j > sim) { sim = j; best = norm(o); } }
      if (best && sim >= 0.25 && realEdit(best, n)) bullets.push({ role: norm(role.title), before: best.slice(0, 400), after: n.slice(0, 400) });
    });
  });
  const summary = after && realEdit(before, after) ? { before: before.slice(0, 900), after: after.slice(0, 900) } : null;
  if (!summary && !bullets.length) return null;
  return { summary, bullets };
}

export async function scoreJob(job, log) {
  let cvs = await allCvs();
  if (!cvs.length) { log('Add your CV on the Setup page first.'); return; }
  if (!job.description || job.description.trim().length < 30) { await store.updateJob(job.jobId, { status: 'skipped', reason: 'No job description' }); return; }
  const why = preFilter(job);
  if (why) { await store.updateJob(job.jobId, { status: 'skipped', reason: why }); log(`Skipped: ${String(job.title || '').split('\n')[0].trim()} (${why})`); return; }

  const jobTitle = String(job.title || '').split('\n')[0].trim();
  // Another job type the user added (job_types.js): a wider match, the CV they picked for it, and
  // the CV and letter written around transferable skills. Federal jobs keep their own rules.
  const jt = job.source === 'usajobs' ? null : jobTypes.typeFor(jobTitle, { searchTerms: cfg.PRIMARY_SEARCHES || [], jobTypes: cfg.JOB_TYPES || [] });
  if (jt && jt.cvId && cvs.some((c) => c.id === jt.cvId)) cvs = cvs.filter((c) => c.id === jt.cvId);
  // A CV uploaded for one career track is only used for that track's jobs.
  else if (!jt && cvs.some((c) => !c.trackOnly)) cvs = cvs.filter((c) => !c.trackOnly);
  const tag = jt ? { jobType: jt.id } : {};
  // Federal jobs: one match level wider than the user's setting (see federal_jd.js).
  const level = jt ? 'wide' : job.source === 'usajobs' ? widerLevel(cfg.MATCH_LEVEL) : cfg.MATCH_LEVEL;
  // Faster: the role check and the keyword scoring (each an AI call) run at the same time.
  const scoreText = (job.source === 'usajobs' && job.scoreText) || job.description;
  const scoreOpts = { federal: job.source === 'usajobs' && !!job.scoreText, jobbank: job.source === 'jobbank', title: jobTitle, company: job.company, location: job.location };
  const scored = Promise.all(cvs.map((c) => { const raw = cleanText(c.text); return cvScorer.scoreCV(raw, scoreText, scoreOpts).then((r) => ({ r }), (err) => ({ err })); }));
  try {
    const rel = await isRelevantRole({ jobTitle, jdText: job.description, targetRoles: cfg.JOB_SEARCHES });
    if (!rel.relevant) { await store.updateJob(job.jobId, { status: 'skipped', reason: `Off-target role: ${rel.reason}` }); log(`Skipped: ${jobTitle} (not the kind of role you search for)`); return; }
  } catch (_) { /* fail open */ }

  await store.updateJob(job.jobId, { status: 'processing', step: 'Reading the job', ...tag });
  log(`Scoring: ${jobTitle} @ ${job.company}${jt ? ` (your "${jt.title}" job type)` : ''}${cvs.length > 1 ? ` (${cvs.length} CVs)` : ''}`);
  // Same rule as the app's Scorer, for each CV: the must-haves check (cv_scorer.matchFit) decides
  // if it fits; a fitting CV gets the missing keywords added. The best fitting CV is used.
  let best = null;
  const results = await scored;
  for (let ci = 0; ci < cvs.length; ci++) {
    const c = cvs[ci];
    const raw = cleanText(c.text);
    let r;
    // Federal jobs: scored on the specialized experience paragraph, tailored to the full advert.
    try { if (results[ci].err) throw results[ci].err; r = results[ci].r; }
    catch (e) {
      // Never guess a score: try the job again later, then skip it.
      const n = (job.retryCount || 0) + 1;
      if (n > 2) { log('Could not score ' + job.title + ', skipped.'); await store.updateJob(job.jobId, { status: 'skipped', reason: "Couldn't check how well your CV matches this job" }); return; }
      log('Scoring failed (' + e.message + '), will retry later.'); await store.updateJob(job.jobId, { status: 'pending', retryCount: n }); return;
    }
    const fit = cvScorer.matchFit(raw, r.allKeywords, level);
    let score = r.score, text = raw;
    if (fit.pass && score < BOOST_TARGET && (r.missingKeywords || []).length) { text = boostCVText(raw, r.missingKeywords); score = cvScorer.rescoreCV(text, r.allKeywords).score; }
    if (!best || (fit.pass && !best.fit.pass) || (fit.pass === best.fit.pass && score > best.score)) best = { cv: c, raw, cvText: text, score, before: r.score, fit, missing: r.missingKeywords || [], all: r.allKeywords || [] };
  }
  // best.cvText has the advert's missing keywords added as "Additional Skills" (boostCVText): that
  // padded text is only for the match score. Everything that goes to an employer (the full-text
  // CV below, and the CV text screening answers are written from) uses the person's real CV.
  const cv = best.cv, raw = best.raw, missing = best.missing;
  let score = best.score;
  const cvText = raw;
  // Career changers: an entry-level job the keyword check turned down gets one recruiter-style
  // AI look at transferable skills (bot/modules/transferable.js). Only for people who target
  // entry level or added this as a job type; a clear keyword pass never gets here.
  let via = 'keywords';
  // Not set counts too: only people who said they target mid level or above are left out.
  const entryTarget = ['entry', 'junior', ''].includes(cfg.APPLICANT.experienceLevel || '') || !!jt;
  // Also when the keyword check only just passed: such a CV rarely reaches the keyword floor after
  // tailoring (seen: 14% against 35%), so it was skipped later anyway.
  const weak = !best.fit.pass || best.score < cvScorer.sentFloor(level);
  if (weak && !job.userPicked && job.source !== 'usajobs' && entryTarget && isEntryJob(jobTitle, job.description)) {
    let tc = await transferableCheck(best.raw, jobTitle, job.description);
    if (tc.error) tc = await transferableCheck(best.raw, jobTitle, job.description); // a busy AI: once more
    if (!tc.eligible && !best.fit.pass) log(`Not a career move fit: ${jobTitle} (${tc.error ? 'AI check failed' : tc.disqualifiers.length ? 'needs ' + tc.disqualifiers.slice(0, 2).join(', ') : 'not enough related experience'})`);
    if (tc.eligible) { via = 'transferable'; best.fit = { ...best.fit, pass: true }; log(`Career move fit: ${jobTitle} (${tc.evidence.slice(0, 3).join(', ')})`); }
    else if (tc.disqualifiers.length) best.fit = { ...best.fit, reason: `${best.fit.reason}; needs ${tc.disqualifiers.slice(0, 2).join(', ')}`.slice(0, 160) };
  }
  const careerMove = !!jt || via === 'transferable';
  // A close miss the user picked themselves ("Tailor and send") goes through the match checks.
  if (!best.fit.pass && !job.userPicked) {
    await store.updateJob(job.jobId, { status: 'skipped', cvScore: score, reason: `Not a close enough match (${best.fit.reason})` });
    log(`Skipped: ${jobTitle} (not a close enough match, ${best.fit.reason})`); return;
  }

  // Faster: the cover letter is written while the CV is tailored (it needs neither the other).
  await store.updateJob(job.jobId, { step: `Writing your CV (${score}% match)` }).catch(() => {});
  const coverP = job.source === 'usajobs' ? null : generateCoverLetter(jobTitle, job.company, job.description, raw, missing, { transferable: careerMove }).catch(() => null);

  // Tailored CV in the app's fixed layout.
  const full = `${cfg.APPLICANT.firstName} ${cfg.APPLICANT.lastName}`.trim();
  const paths = buildPaths('/jobai/output/saved_cvs', '/jobai/output', cfg.RESUME_FILENAME, jobTitle, job.company, score, full);
  const pdfOpts = full ? { overrideName: full } : {};
  let rendered = false, rescored = false, federal = null, changes = null;
  try {
    const base = parseCV(raw, pdfOpts);
    const bullets = (base.experience || []).reduce((n, r) => n + (r.bullets ? r.bullets.length : 0), 0);
    if (!base.experience.length || !bullets) throw new Error('no work experience parsed');
    const missingSet = new Set(missing.map((k) => String(k).toLowerCase()));
    const matchedKeywords = best.all.filter((k) => k && k.term && !missingSet.has(String(k.term).toLowerCase()));
    const t = await tailorStructured(base, jobTitle, job.description, missing, raw, { matchedKeywords, transferable: careerMove });
    changes = whatChanged(base, t);
    const A = cfg.APPLICANT;
    const contact = [A.location, A.phone, A.email].map((s) => String(s || '').trim()).filter(Boolean).join('   |   ');
    if (contact) t.contact = contact;
    const sub = String(t.subtitle || '').trim();
    if (!sub || /[™®]|[^\x00-\x7F]/.test(sub) || /\bsummary\b|work experience|\bprofile\b|\beducation\b|\bskills\b/i.test(sub)) t.subtitle = jobTitle;
    if (t.profile) t.profile = String(t.profile).replace(/\bsummary\b[\s™®]*\bwork experience\b/gi, ' ').replace(/[™®]/g, '').replace(/\s{2,}/g, ' ').trim();
    if (job.source === 'usajobs') {
      // Federal resume: Letter size, 2 pages at most, hours per week, citizenship.
      const fed = cfg.FEDERAL || {};
      const r = await writeFederalPDF(t, paths.saved, writeStructuredPDF, { hoursPerWeek: fed.hoursPerWeek, usCitizen: fed.usCitizen, pdfOptions: pdfOpts });
      federal = { pages: r.pages, missingMonths: r.missingMonths };
    } else Object.assign(t, await writeFittedPDF(t, paths.saved, pdfOpts)); // 1 to 2 pages (see cv_pdf_writer)
    rendered = true;
    // Show the match of the CV that is actually sent, not the scoring addendum.
    if (best.all.length) { score = cvScorer.rescoreCV(structuredText(t), best.all).score; rescored = true; }
  } catch (e) { log('Structured CV failed (' + e.message + '), using the full-text layout.'); }
  if (!rendered) {
    try { await writePDF(cvText, paths.saved, pdfOpts); }
    catch (e) { await store.updateJob(job.jobId, { status: 'skipped', reason: 'CV could not be created' }); return; }
    // The match of the CV actually sent (the real one), so the minimum-match check below applies here too.
    if (best.all.length) { score = cvScorer.rescoreCV(cvText, best.all).score; rescored = true; }
  }

  // Too weak even after tailoring: skip it rather than spend an application on it.
  // A career-move job can't reach a keyword floor without claiming experience the person hasn't
  // got (a test: 11% after tailoring). It was already judged on transferable skills, with at
  // least 2 real pieces of evidence and no missing requirement, so the floor doesn't apply.
  const floor = via === 'transferable' ? 0 : cvScorer.sentFloor(level);
  // Federal jobs skip this: nothing is sent, the user sees the match % and decides on USAJOBS.
  if (rescored && score < floor && job.source !== 'usajobs' && !job.userPicked) {
    await store.updateJob(job.jobId, { status: 'skipped', cvScore: score, reason: `Not a close enough match (tailored CV matches ${score}%, needs ${floor}%)` });
    log(`Skipped: ${jobTitle} (tailored CV only matches ${score}%, needs ${floor}%)`); return;
  }

  // Federal jobs: the user applies on USAJOBS with the resume, so no cover letter, no review step.
  if (job.source === 'usajobs') {
    await store.updateJob(job.jobId, { status: 'cv_ready', cvPath: paths.saved, cvScore: score, cvScoreBefore: best.before, step: '', cvName: cv.label || cv.name, cvText: cvText.slice(0, 8000), federal: federal || { fullText: true } });
    log(`✓ Federal resume ready (${score}%): ${jobTitle}`);
    return;
  }
  const coverLetter = coverP ? await coverP : null;
  // "Review before applying" (Search preferences): hold it for the user, as the app does.
  const review = !!((await store.get('settings')) || {}).reviewBeforeApply;
  await store.updateJob(job.jobId, { status: review ? 'awaiting_review' : 'cv_ready', cvPath: paths.saved, cvScore: score, cvScoreBefore: best.before, step: '', gate: via, cvName: cv.label || cv.name, cvText: cvText.slice(0, 8000), ...(coverLetter ? { coverLetter } : {}), ...(changes ? { changes } : {}) });
  log(review ? `✓ CV tailored (${score}%), waiting for your review: ${jobTitle}` : `✓ CV tailored (${score}%): ${jobTitle}`);
}

// "Tailor for a job" tab: the user pastes an advert and gets a tailored CV + cover letter now.
// Same pipeline as scoreJob (best of their CVs, structured tailoring, never invents experience),
// but nothing is skipped: a weak match is still tailored and the result says how well it fits.
export async function tailorPasted({ title, company, description, cvId }, log = () => {}) {
  let cvs = await allCvs();
  if (cvId) cvs = cvs.filter((c) => (c.id || '') === cvId).concat(cvs.filter((c) => (c.id || '') !== cvId)).slice(0, 1);
  if (!cvs.length) throw new Error('Add your CV first (Setup, then CVs).');
  const jobTitle = String(title || '').split('\n')[0].trim() || 'This job';
  const level = cfg.MATCH_LEVEL;
  let best = null;
  for (const c of cvs) {
    const raw = cleanText(c.text);
    log('Checking your CV against the advert');
    const r = await cvScorer.scoreCV(raw, description, {});
    const fit = cvScorer.matchFit(raw, r.allKeywords, level);
    let score = r.score, text = raw;
    if (!best || score > best.score) best = { cv: c, raw, cvText: text, score, before: r.score, fit, missing: r.missingKeywords || [], all: r.allKeywords || [] };
  }
  const full = `${cfg.APPLICANT.firstName} ${cfg.APPLICANT.lastName}`.trim();
  const paths = buildPaths('/jobai/output/saved_cvs', '/jobai/output', cfg.RESUME_FILENAME, jobTitle, company || 'Employer', best.score, full);
  const pdfOpts = full ? { overrideName: full } : {};
  let score = best.score, rendered = false;
  log('Rewriting your CV for this job');
  try {
    const base = parseCV(best.raw, pdfOpts);
    const bullets = (base.experience || []).reduce((n, r) => n + (r.bullets ? r.bullets.length : 0), 0);
    if (!base.experience.length || !bullets) throw new Error('no work experience parsed');
    const missingSet = new Set(best.missing.map((k) => String(k).toLowerCase()));
    const matchedKeywords = best.all.filter((k) => k && k.term && !missingSet.has(String(k.term).toLowerCase()));
    const t = await tailorStructured(base, jobTitle, description, best.missing, best.raw, { matchedKeywords });
    const A = cfg.APPLICANT;
    const contact = [A.location, A.phone, A.email].map((s) => String(s || '').trim()).filter(Boolean).join('   |   ');
    if (contact) t.contact = contact;
    const sub = String(t.subtitle || '').trim();
    if (!sub || /[™®]|[^\x00-\x7F]/.test(sub) || /\bsummary\b|work experience|\bprofile\b|\beducation\b|\bskills\b/i.test(sub)) t.subtitle = jobTitle;
    if (t.profile) t.profile = String(t.profile).replace(/\bsummary\b[\s™®]*\bwork experience\b/gi, ' ').replace(/[™®]/g, '').replace(/\s{2,}/g, ' ').trim();
    Object.assign(t, await writeFittedPDF(t, paths.saved, pdfOpts));
    rendered = true;
    if (best.all.length) score = cvScorer.rescoreCV(structuredText(t), best.all).score;
  } catch (e) { log('Using the full-text layout (' + e.message + ')'); }
  if (!rendered) await writePDF(best.cvText, paths.saved, pdfOpts);
  log('Writing your cover letter');
  let coverLetter = '';
  try { coverLetter = await generateCoverLetter(jobTitle, company || 'your company', description, best.raw, best.missing); } catch (_) {}
  // Skills the advert asks for that the CV does not show (never added to the CV as claims).
  const gaps = [...new Set(best.missing.map((k) => String(k && k.term ? k.term : k).trim()).filter((k) => k && k.length <= 40 && !/[?|]/.test(k)))].slice(0, 8);
  return { cvPath: paths.saved, fileName: String(paths.saved).split('/').pop(), tailored: rendered, score, before: best.before, fits: !!best.fit.pass, fitReason: best.fit.reason || '', gaps, coverLetter, cvName: best.cv.label || best.cv.name || 'Main CV' };
}
