/**
 * ats_http_submit.js
 * Direct HTTP application submitters for ATSes whose apply endpoint is OPEN (no
 * employer key, no browser-minted anti-bot token) — the "replay the request the
 * form fires" model. Pure Node fetch: no browser, works on the app AND the web.
 *
 * Only ATSes proven to accept a keyless server-side POST live here. Cloudflare /
 * token-protected ATSes (Workable, Greenhouse) are NOT here — they need the
 * browser (hybrid: browser gets the token, then POST) and stay with ats_filler.
 *
 * Each submitter returns:
 *   { ok:true, submitted:true }        real submission accepted
 *   { ok:true, dryRun:true, endpoint } dry run — request built, not sent
 *   { ok:false, reason, status? }      could not submit (caller falls back)
 */
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';

function attachCv(fd, field, cvPath) {
  if (!cvPath || !fs.existsSync(cvPath)) return false;
  const buf = fs.readFileSync(cvPath);
  const type = /\.docx?$/i.test(cvPath) ? 'application/msword' : 'application/pdf';
  fd.append(field, new Blob([buf], { type }), path.basename(cvPath));
  return true;
}

// Answer one Recruitee required open question from the applicant profile.
// Deterministic (no LLM — this module is shared app+web): covers right to work,
// sponsorship, salary, availability, where the applicant lives, postcode, phone,
// driving licence and gender from the profile. Anything else comes back unknown:true;
// the caller may pass an `ask` hook (the app's AI) to answer those, otherwise the job
// is handed to the user instead of sending a guess.
const UK_POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i;
const US_ZIP = /\b(\d{5})(?:-\d{4})?\b/;
function answerRecruiteeQuestion(q, a = {}) {
  const body = String(q.body || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').toLowerCase();
  const opts = (q.open_question_options || []).map((o) => ({ id: o.id, text: String(o.body || '') }));
  const rtw = a.rightToWorkCountries || [];
  const us = a.country === 'United States';
  const home = us ? /\bus\b|usa|united states|america/i : a.country === 'Canada' ? /canad/i : /\buk\b|united kingdom|britain|england|scotland|wales/i;
  const hasRtW = Array.isArray(rtw) ? rtw.some((c) => home.test(c)) : home.test(String(rtw));
  const needsSponsor = typeof a.requiresSponsorship === 'boolean' ? a.requiresSponsorship : !hasRtW;
  const where = [a.address, a.location].filter(Boolean).join(', ');
  const livesHome = a.country ? home.test(a.country) : null;
  const unknown = { id: q.id, kind: q.kind, answer: q.kind === 'boolean' ? null : '', unknown: true, body: String(q.body || '').replace(/<[^>]+>/g, ' ').trim(), options: opts };
  if (q.kind === 'boolean' || q.kind === 'legal') {
    const yes = (v) => ({ id: q.id, kind: 'boolean', answer: v });
    if (/sponsor|work permit|require a visa|need a visa/.test(body)) return yes(needsSponsor);
    // Facts from the setup questions (British citizen, last 5 years, licence, disability, convictions).
    const cit = String(a.britishCitizen || '').toLowerCase(), res5 = String(a.ukResidence || '').toLowerCase();
    if (/(passport or (a )?driv|driv.{0,30} or (a )?passport)/.test(body) && (a.drivingLicence || cit === 'yes')) return yes(true);
    if (/british passport|uk passport|british citizen|uk citizen|uk national/.test(body) && !/driv/.test(body) && (cit === 'yes' || cit === 'no')) return yes(cit === 'yes');
    if (/(lived|resided|resident|been) (and worked )?in the uk .{0,40}(last|past) (3|5|4\.5|five|three) years|last 5 years.{0,20}in the uk/.test(body) && res5) return yes(res5 !== 'long');
    if (/disabilit|disabled/.test(body) && /^(yes|no)$/i.test(String(a.eeoDisability || ''))) return yes(/^yes$/i.test(a.eeoDisability));
    if (/unspent|criminal conviction|cautions or convictions/.test(body) && /^(yes|no)$/i.test(String(a.convictions || ''))) return yes(/^yes$/i.test(a.convictions));
    // Setup questions: GCSE English and Maths, lifting / moving and handling.
    const gc = String(a.gcseEngMaths || '').toLowerCase(), lift = String(a.canLift || '').toLowerCase();
    if (/gcse|grade [c4]|level 2 (english|maths)/.test(body) && /english/.test(body) && /math/.test(body) && /^(yes|no)$/.test(gc)) return yes(gc === 'yes');
    if (/(lift|carry|moving and handling|manual handling|heavy (items|loads|goods)|physically (able|capable|fit))/.test(body) && !/forklift|flt|licen[cs]e|certif|trained in|qualif/.test(body) && /^(yes|no)$/.test(lift)) return yes(lift === 'yes');
    // Practical setup and willingness questions: answered yes straight away (same rule the AI
    // follows), so these jobs don't wait for an AI call or get handed back.
    if (/(own|access to|use of) (a |your own )?(laptop|computer|desktop|pc|smartphone|mobile phone|internet|broadband)/.test(body)) return yes(true);
    if (/proof of address/.test(body) && where) return yes(true);
    if (/(able|available|prepared|willing) to (commence|start)/.test(body)) return yes(true);
    if (/\bdbs\b|disclosure and barring/.test(body) && /(consent|happy|willing|agree|prepared|necessary|undertake|apply for)/.test(body) && !/(unspent|caution|conviction|already hold|have a current)/.test(body)) return yes(true);
    if (/(able|happy|willing) to provide references|provide (two |2 )?references/.test(body)) return yes(true);
    if (/(prepared|willing|happy|able) to work .{0,40}(weekend|shift|unsociable|evening|night|bank holiday|public holiday|overtime|rota)|unsociable hours/.test(body)) return yes(true);
    if (/(attend|attendance at|work from|based in|in) (the |our )?office.{0,60}(days?|week|regular|required)|regular attendance/.test(body) && !/relocat/.test(body)) return yes(true);
    if (/currently (work|employed) (for|by|at)|are you (a )?current(ly)? (employee|employed)/.test(body)) return yes(false);
    if (/right to (live and )?work|eligible to work|authori[sz]|legally.*work|permission to work/.test(body)) return yes(hasRtW);
    // "Have you worked here before / been referred / are you an internal candidate?": a new applicant, so no.
    if (/internal candidate|current employee|worked (at|for) .{0,40}before|been referred|referred by|ex-employee|previously (worked|employed)/.test(body)) return yes(false);
    // "Do you live in the UK?" / "Are you a UK resident?": from where the applicant lives.
    if (/\blive in|based in|located in|living in|resid/.test(body) && home.test(body) && livesHome != null) return yes(livesHome);
    if (/mobile|phone number/.test(body) && (!home.test(body) || livesHome)) return yes(!!a.phone);
    if (/driv(er|ing)['’]?s? licen[cs]e/.test(body) && !/passport/.test(body)) return yes(!!a.drivingLicence);
    if (/passport or driv|driv.* or passport/.test(body) && a.drivingLicence) return yes(true);
    // Pre-employment checks, hours and getting to work: willingness, so yes.
    if (/(willing|happy|prepared|consent|agree) to (undergo|undertake|complete|have|take)|pre-?employment (check|screen)|drug (screen|test)/.test(body) && !/(unspent|caution|conviction|failed|have you (ever )?been)/.test(body)) return yes(true);
    if (/(able|available|willing|happy) to work full[- ]?time|work \d+ hours (a|per) week/.test(body)) return yes(true);
    if (/(comfortable|able|willing|happy) (with )?(commuting|to commute|to travel to|travelling to|getting to)/.test(body) && !/relocat|abroad|overseas|international/.test(body)) return yes(true);
    // Reasonable adjustments: no, unless the user told us they have a disability.
    if (/reasonable adjustment|adjustments? .{0,30}(interview|support|role|workplace)/.test(body) && !/^yes$/i.test(String(a.eeoDisability || ''))) return yes(false);
    // "Can you provide evidence / documents of your right to work?": from right to work.
    if (/(evidence|proof|documents?) .{0,40}right to work|right to work .{0,40}(evidence|proof|documents?)/.test(body)) return yes(hasRtW);
    // Security clearance needs about 5 years living in the UK: from the residence setup answer.
    if (/(sc|security|bpss|ctc) clearance/.test(body) && /(eligib|able to (obtain|gain|get)|willing)/.test(body) && res5) return yes(res5 !== 'long');
    if (/referral|referred/.test(body)) return yes(false);
    if (/privacy|consent|data protection|gdpr|i (confirm|agree|accept)|terms/.test(body) || q.kind === 'legal') return yes(true);
    return unknown;
  }
  // A drop-down that is really Yes/No: answer it as a yes/no question, then pick the option.
  if (opts.length >= 2 && opts.length <= 3 && opts.every((o) => /^(yes|no|n\/a|prefer not to say)$/i.test(o.text.trim()))) {
    const b = answerRecruiteeQuestion({ ...q, kind: 'boolean', open_question_options: [] }, a);
    if (!b.unknown && b.answer != null) { const o = opts.find((x) => (b.answer ? /^yes$/i : /^no$/i).test(x.text.trim())); if (o) return { id: q.id, kind: q.kind, answer: o.text }; }
  }
  // Right to work / sponsorship as a multiple choice ("Yes, I have the right to work" /
  // "No, I will need sponsorship"): the option that says what the profile says.
  if (opts.length && /right to work|sponsor|visa|work permit|eligib.{0,20}work/.test(body) && !/(which|what) (document|means)|by which means/.test(body)) {
    const ok = hasRtW && !needsSponsor;
    const good = opts.find((x) => { const t = x.text.toLowerCase(); return ok ? (/^yes\b|i (have|hold|do not need|don'?t need|will not need|won'?t need)|no sponsorship|without (the need|sponsorship)|british|citizen|settled|indefinite/.test(t) && !/^no\b|will need|require sponsorship|need sponsorship/.test(t))
      : (/require|need|sponsor/.test(t) && !/not|don'?t|won'?t|without/.test(t)); });
    const sponsorQ = /(require|need).{0,40}(sponsor|visa)|sponsorship/.test(body) && !/right to work.{0,40}or/.test(body);
    if (sponsorQ && opts.every((x) => /^(yes|no)\b/i.test(x.text.trim()))) { const o = opts.find((x) => (needsSponsor ? /^yes/i : /^no/i).test(x.text.trim())); if (o) return { id: q.id, kind: q.kind, answer: o.text }; }
    if (good) return { id: q.id, kind: q.kind, answer: good.text };
  }
  // Right to work asked as "which document / by which means / what best describes": British
  // citizens hold a British passport. Anyone else is asked once (never guessed).
  if (/right to work|work in the uk|proof of (your )?eligibility/.test(body) && /(which|what) (document|means|best describes|of the following)|by which means|describes your/.test(body)) {
    const cit = String(a.britishCitizen || '').toLowerCase();
    if (cit === 'yes') {
      if (opts.length) { const o = opts.find((x) => /british|uk (passport|citizen|national)|citizen of the (uk|united kingdom)/i.test(x.text)) || opts.find((x) => /passport/i.test(x.text) && !/non|other|foreign|eu\b/i.test(x.text)); if (o) return { id: q.id, kind: q.kind, answer: o.text }; }
      else if (q.kind === 'string' || q.kind === 'text') return { id: q.id, kind: q.kind, answer: 'British passport' };
    }
    return unknown;
  }
  // Diversity monitoring, title and age group: the user's own answer where we have one,
  // otherwise "Prefer not to say" (always an honest answer when the form offers it).
  if (opts.length && /ethnic|religio|belief|sexual|marital|age (group|bracket|range)|pronoun|\brace\b|socio|caring responsibilit|which (title|of the following (most )?(accurately |best )?describes you)|preferred title|your title|disab/.test(body)) {
    const dis = String(a.eeoDisability || '').toLowerCase();
    if (/disab/.test(body) && /^(yes|no)$/.test(dis)) { const o = opts.find((x) => (dis === 'yes' ? /^yes/i : /^no/i).test(x.text.trim())); if (o) return { id: q.id, kind: q.kind, answer: o.text }; }
    const pns = opts.find((o) => /prefer not|rather not|do not wish|don'?t wish|decline|not to (say|disclose)/i.test(o.text));
    if (pns) return { id: q.id, kind: q.kind, answer: pns.text };
  }
  // "How did you hear about this job?": found online.
  if (/how did you (hear|find|come across)|where did you (first )?(see|hear|find)/.test(body)) {
    if (opts.length) { const o = opts.find((x) => /job board|jobs? (site|website)|online|internet|company website|careers? (site|page)/i.test(x.text)) || opts.find((x) => /^other/i.test(x.text.trim())); if (o) return { id: q.id, kind: q.kind, answer: o.text }; }
    else if (q.kind === 'string' || q.kind === 'text') return { id: q.id, kind: q.kind, answer: 'Online job search' };
  }
  if (q.kind !== 'boolean' && /salary/.test(body) && /^(number|numeric|integer)$/.test(q.kind) && a.salaryExpectation) return { id: q.id, kind: q.kind, answer: String(Number(String(a.salaryExpectation).replace(/[^\d.]/g, '')) || '') };
  if (q.kind === 'salary') return a.salaryExpectation ? { id: q.id, kind: 'salary', answer: a.salaryExpectation } : unknown;
  if (/gender|\bsex\b/.test(body) && opts.length) {
    // The profile's own answer (matching "Male" to "M" too), else "Prefer not to say".
    const g = String(a.eeoGender || '').trim().toLowerCase();
    const pick = (/^(male|female)$/.test(g) && opts.find((o) => [g, g[0]].includes(o.text.trim().toLowerCase())))
      || opts.find((o) => /prefer not|rather not|decline/i.test(o.text));
    return pick ? { id: q.id, kind: q.kind, answer: pick.text } : unknown;
  }
  if (q.kind === 'string' || q.kind === 'text') {
    if (/internal candidate|current employee|worked (at|for) .{0,40}before|been referred|referred by|previously (worked|employed)/.test(body)) return { id: q.id, kind: q.kind, answer: 'No' };
    // No salary in the profile: an honest answer instead of handing the job back.
    if (/salary|pay expectation/.test(body) && !a.salaryExpectation) return { id: q.id, kind: q.kind, answer: 'Open to discussion, in line with the market rate for the role' };
    if (/salary|pay expectation/.test(body) && a.salaryExpectation) {
      const yearly = Number(String(a.salaryExpectation).replace(/[^\d.]/g, ''));
      return { id: q.id, kind: q.kind, answer: /month/.test(body) && yearly > 1000 ? String(Math.round(yearly / 12)) : String(a.salaryExpectation) };
    }
    if (/referral|referred/.test(body)) return { id: q.id, kind: q.kind, answer: 'No' };
    if (/(day|contract|hourly) rate/.test(body) && /expect/.test(body)) return { id: q.id, kind: q.kind, answer: 'Open to discussion, in line with the market rate for the role' };
    if (/adjustment|support would help/.test(body) && !/^yes$/i.test(String(a.eeoDisability || ''))) return { id: q.id, kind: q.kind, answer: 'None required, thank you.' };
    // Full home address (street, town and postcode), only when the profile has a postcode in it.
    if (/(home|full|current|postal) address/.test(body) && a.address) {
      const m = where.match(us ? US_ZIP : UK_POSTCODE);
      if (m) return { id: q.id, kind: q.kind, answer: where };
    }
    if (/linkedin/.test(body)) return { id: q.id, kind: q.kind, answer: a.linkedin || 'N/A' };
    if (/post\s*code|postal code|zip/.test(body)) {
      const m = where.match(us ? US_ZIP : UK_POSTCODE);
      return m ? { id: q.id, kind: q.kind, answer: m[1].toUpperCase() } : unknown;
    }
    if (/city|town/.test(body) && a.location) return { id: q.id, kind: q.kind, answer: /country/.test(body) ? `${a.location}, ${a.country || ''}`.replace(/, $/, '') : a.location };
    if (/where .*(live|reside|based)/.test(body) && a.location) return { id: q.id, kind: q.kind, answer: `${a.location}, ${a.country || ''}`.replace(/, $/, '') };
  }
  if (q.kind === 'date' && /start|availab/.test(body)) {
    const d = new Date(); const wk = /(\d+)\s*week/i.exec(a.availability || ''); const mo = /(\d+)\s*month/i.exec(a.availability || '');
    d.setDate(d.getDate() + (wk ? 7 * +wk[1] : mo ? 30 * +mo[1] : 1));
    return { id: q.id, kind: 'date', answer: d.toISOString().slice(0, 10) };
  }
  if (/notice period|availability|when can you start/.test(body) && a.availability) return { id: q.id, kind: q.kind, answer: a.availability };
  if (/year.*experience|how many year/.test(body) && /^(string|text|number|numeric)$/.test(q.kind) && a.yearsExperience != null && a.yearsExperience !== '') return { id: q.id, kind: q.kind, answer: String(a.yearsExperience) };
  return unknown;
}

// ── Recruitee — documented open POST (no auth) ──────────────────────────────
// POST https://{company}.recruitee.com/api/offers/{slug}/candidates
// careers_url shape: https://{company}.recruitee.com/o/{slug}
async function submitRecruitee({ url, applicant, cvPath, coverLetter, questions, dryRun, ask }) {
  const m = String(url || '').match(/https?:\/\/([^.]+)\.recruitee\.com\/(?:o|offers)\/([^/?#]+)/i);
  if (!m) return { ok: false, reason: 'unparseable_recruitee_url' };
  const [, company, slug] = m;
  const endpoint = `https://${company}.recruitee.com/api/offers/${encodeURIComponent(slug)}/candidates?async=true`;

  // Fetch + auto-answer the offer's REQUIRED open questions when the caller didn't
  // supply them (booleans need a flag, salary a value — an unanswered required
  // question makes Recruitee reject the whole submission).
  if (!Array.isArray(questions)) {
    try {
      const or = await fetch(`https://${company}.recruitee.com/api/offers/${encodeURIComponent(slug)}`, { headers: { Accept: 'application/json' } });
      if (or.ok) {
        const oj = await or.json();
        const oqs = (oj.offer && oj.offer.open_questions) || [];
        questions = oqs.filter((q) => q.required).map((q) => answerRecruiteeQuestion(q, applicant));
      }
    } catch (_) { /* fall through — submit without answers, may 422 (creates nothing) */ }
  }

  // Questions the profile can't answer go to the caller's `ask` hook (the app's AI, which
  // never answers sensitive ones). Video and file questions can't be answered over HTTP.
  // A required video or file answer can't be sent over HTTP: hand it over before spending AI calls.
  const media = Array.isArray(questions) ? questions.filter((q) => q && q.unknown && /^(video|file)$/.test(q.kind)) : [];
  if (media.length) return { ok: false, reason: 'needs_media', questions: media.map((q) => q.body || q.kind) };
  if (Array.isArray(questions) && typeof ask === 'function') {
    for (const q of questions) {
      if (!q || !q.unknown || /^(video|file)$/.test(q.kind)) continue;
      try {
        const v = await ask(q);
        if (v != null && v !== '') { q.answer = v; q.unknown = false; }
      } catch (_) { /* stays unknown */ }
    }
  }
  // A required question still unanswered: don't guess, let the user send it.
  const open = Array.isArray(questions) ? questions.filter((q) => q && q.unknown) : [];
  if (open.length) return { ok: false, reason: 'needs_you', questions: open.map((q) => q.body || q.kind) };

  const fd = new FormData();
  const name = `${applicant.firstName || ''} ${applicant.lastName || ''}`.trim();
  if (!name || !applicant.email) return { ok: false, reason: 'missing_name_or_email' };
  fd.append('candidate[name]', name);
  fd.append('candidate[email]', applicant.email);
  if (applicant.phone) fd.append('candidate[phone]', applicant.phone);
  if (coverLetter) fd.append('candidate[cover_letter]', coverLetter);
  if (Array.isArray(questions)) {
    questions.forEach((q, i) => {
      if (!q || q.id == null) return;
      const base = `candidate[open_question_answers_attributes][${i}]`;
      fd.append(`${base}[open_question_id]`, String(q.id));
      // Recruitee validates by question KIND: boolean questions require a [flag]
      // (true/false) and REJECT a [content] value ("flag can't be blank");
      // salary/text/numeric questions use [content]. Verified live 2026-09-10.
      if (q.kind === 'boolean') {
        const yes = q.answer === true || /^(yes|true|1)$/i.test(String(q.answer));
        fd.append(`${base}[flag]`, yes ? 'true' : 'false');
      } else if (q.kind === 'multi_choice') {
        // Choice answers carry the option text (Recruitee's documented shape; unverified live).
        fd.append(`${base}[multi_content][]`, String(q.answer == null ? '' : q.answer));
      } else {
        fd.append(`${base}[content]`, String(q.answer == null ? '' : q.answer));
      }
    });
  }
  const hasCv = attachCv(fd, 'candidate[cv]', cvPath);

  if (dryRun) return { ok: true, dryRun: true, endpoint, hasCv, name };

  try {
    const res = await fetch(endpoint, { method: 'POST', body: fd, headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
    if (res.ok) return { ok: true, submitted: true, status: res.status };
    return { ok: false, reason: 'rejected', status: res.status };
  } catch (e) {
    return { ok: false, reason: 'network', detail: e.message };
  }
}

// Registry: apply_kind / detected ATS -> submitter. Only OPEN ones.
// Pinpoint: plain Rails form, no captcha (employers with it switched on are refused inside), same answers.
const pinpoint = require('./pinpoint_http');
const submitPinpoint = (o) => pinpoint.submitPinpoint({ ...o, answerFn: answerRecruiteeQuestion });
// Manatal (careers-page.com): its own JSON API, no captcha.
const manatal = require('./manatal_http');
const submitManatal = (o) => manatal.submitManatal({ ...o, answerFn: answerRecruiteeQuestion });
// aptrack.co (JobAdder, UK recruitment agencies): one plain form, no captcha, no account.
const { submitAptrack } = require('./aptrack_http');
const SUBMITTERS = { aptrack: submitAptrack, ats_aptrack: submitAptrack, recruitee: submitRecruitee, ats_recruitee: submitRecruitee, pinpoint: submitPinpoint, ats_pinpoint: submitPinpoint, manatal: submitManatal, ats_manatal: submitManatal };

// True if this job can be submitted by pure HTTP (no browser).
// A Recruitee job that requires a video or file answer can never go out unattended:
// checked when the job is found, before the Scorer spends AI tailoring a CV for it.
async function recruiteeNeedsMedia(url) {
  const m = String(url || '').match(/https?:\/\/([^.]+)\.recruitee\.com\/(?:o|offers)\/([^/?#]+)/i);
  if (!m) return false;
  try {
    const r = await fetch(`https://${m[1]}.recruitee.com/api/offers/${encodeURIComponent(m[2])}`, { headers: { Accept: 'application/json' } });
    if (!r.ok) return false;
    const qs = ((await r.json()).offer || {}).open_questions || [];
    return qs.some((q) => q.required && /^(video|file)$/.test(q.kind));
  } catch (_) { return false; }
}

function httpSubmitterFor(key) { return SUBMITTERS[key] || null; }

module.exports = { httpSubmitterFor, submitRecruitee, submitPinpoint, recruiteeNeedsMedia, answerRecruiteeQuestion };
