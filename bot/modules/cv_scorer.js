// Local ATS keyword scorer — replaces Jobscan website entirely.
// Uses an LLM to extract required keywords from a JD, then deterministically
// checks how many appear in the CV. No browser, no external service.
//
// SEMANTIC MATCHING (2026-09-12): real ATS (Workday, Taleo, SuccessFactors,
// NHS Trac) match on meaning, not just exact strings. A CV that says "user
// acceptance testing" DOES satisfy a JD asking for "UAT". So the LLM now returns,
// for each requirement, its acronym/expansion + accurate synonyms ("alts") and
// whether it is ESSENTIAL, in the SAME single call. Matching counts a term as
// present if the CV contains the term OR any alt; essential terms weigh 2x.
// This (a) stops the score understating true coverage and rejecting good jobs,
// and (b) stops the addendum dumping keywords the CV already covers in other words.

const { llmChat } = require('../../src/services/llm');
const { focusJD } = require('./jd_focus');

// ── Term presence: word-boundary-safe contains ───────────────────────────────
// Short all-letter terms (likely acronyms) must match on a word boundary so
// "AD" doesn't match inside "additional" and "SC" not inside "describe".
// Longer / multi-word / symbol-bearing terms use a plain substring check.
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function hasTerm(cvText, term) {
  const cvLower = String(cvText || '').toLowerCase();
  const t = String(term || '').trim().toLowerCase();
  if (t.length < 2) return false;
  const isShortAcronym = t.length <= 4 && /^[a-z]+$/.test(t);
  if (isShortAcronym) {
    try { return new RegExp(`\\b${escapeRe(t)}\\b`).test(cvLower); }
    catch { return cvLower.includes(t); }
  }
  return cvLower.includes(t);
}

// A keyword object counts as covered if the CV contains its term OR any alt.
function keywordCovered(cvLower, kw) {
  for (const t of [kw.term, ...(kw.alts || [])]) for (const v of termVariants(t)) if (hasTerm(cvLower, v)) return true;
  // Federal adverts (kw.loose): their skills come from duty sentences, so match on word stems
  // ("Human Resource policies" is met by "HR policy"). Other adverts keep the exact check.
  if (kw.loose) for (const t of [kw.term, ...(kw.alts || [])]) if (looseCovered(cvLower, t)) return true;
  for (const t of [kw.term, ...(kw.alts || [])]) for (const v of termVariants(t)) if (formsCovered(cvLower, v)) return true;
  return false;
}

// Same words in another form, close together in the CV: "picking and packing" is met by
// "pick and pack", "loading and unloading" by "load and unload trailers", "FLT counterbalance
// licence" by "counterbalance forklift licence". Terms of 1 to 4 real words only; every word
// must be there (in any form) within a few words of the others. Short acronyms stay exact.
const FORM_STOP = new Set(['and', 'or', 'of', 'the', 'a', 'an', 'to', 'in', 'for', 'with', 'on', 'at', 'by', 'from', 'using', 'your', 'our', 'their',
  'experience', 'experienced', 'knowledge', 'skills', 'skill', 'ability', 'able', 'previous', 'proven', 'strong', 'good', 'basic', 'excellent', 'solid', 'demonstrable', 'relevant']);
const FORM_SAME = { flt: 'forklift', forklifts: 'forklift', license: 'licence', licenses: 'licence', licences: 'licence', organization: 'organisation', organizing: 'organising', organized: 'organised', phone: 'telephone', telephones: 'telephone' };
function formStem(w) {
  let s = FORM_SAME[w] || w;
  if (s.length <= 4) return s;
  const t = s.replace(/ies$/, 'y').replace(/(ings|ing|ers|er|ed|es|s)$/, '');
  s = t.length >= 3 ? t : s;
  if (/([bdgmnprt])\1$/.test(s)) s = s.slice(0, -1); // scann(ing) -> scan, shipp(ing) -> ship
  if (s.length > 4) s = s.replace(/e$/, ''); // resolve / resolving -> resolv
  return s;
}
const formWords = (s) => String(s || '').toLowerCase().split(/[^a-z0-9+#]+/).filter(Boolean);
let formCv = { text: null, pos: null };
function formsCovered(cvLower, term) {
  const raw = formWords(term).filter((w) => !FORM_STOP.has(w));
  if (!raw.length || raw.length > 4) return false;
  if (raw.length === 1 && raw[0].length < 5) return false; // one short word: the exact check decides
  if (formCv.text !== cvLower) {
    const pos = new Map();
    formWords(cvLower).forEach((w, i) => { const k = formStem(w); if (!pos.has(k)) pos.set(k, []); pos.get(k).push(i); });
    formCv = { text: cvLower, pos };
  }
  const lists = raw.map((w) => formCv.pos.get(formStem(w)) || []);
  if (lists.some((l) => !l.length)) return false;
  // All words within 6 words of one place in the CV.
  return lists[0].some((i) => lists.every((l) => l.some((j) => Math.abs(j - i) <= 6)));
}

const LOOSE_STOP = new Set(['and', 'or', 'of', 'the', 'to', 'in', 'for', 'with', 'a', 'an', 'on', 'experience', 'knowledge', 'skills', 'skill', 'ability', 'related', 'various', 'applicable']);
const stem = (w) => w.replace(/(ies|es|s)$/, '').slice(0, 5);
const looseWords = (s) => String(s || '').toLowerCase().replace(/\bhuman resources?\b/g, 'hr').split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !LOOSE_STOP.has(w)).map(stem);
let looseCv = { text: null, words: null }; // the last CV's stems (one CV is scored at a time)
function looseCovered(cvLower, term) {
  const words = looseWords(term);
  if (!words.length) return false;
  if (looseCv.text !== cvLower) looseCv = { text: cvLower, words: new Set(looseWords(cvLower)) };
  const cv = looseCv.words;
  const hits = words.filter((w) => cv.has(w)).length;
  return words.length <= 2 ? hits === words.length : hits >= Math.ceil(words.length * 2 / 3);
}

// Advert wordings a CV rarely repeats word for word: "Outlook / Excel" is met by either
// one, and filler like "suite", "tool" or "knowledge of" is dropped ("Microsoft Office
// suite" -> "Microsoft Office", "ITSM Tool" -> "ITSM").
const FILLER_HEAD_RE = /^(experience|knowledge|understanding|proficiency)( of| in| with)?\s+/i;
const FILLER_TAIL_RE = /\s+(suite|tools?|skills?|experience|knowledge)$/i;
function termVariants(term) {
  const t = String(term || '').trim();
  const out = new Set([t]);
  for (const part of t.split(/\s*\/\s*|\s+or\s+|\s*,\s*/i)) {
    out.add(part.trim());
    out.add(part.trim().replace(FILLER_HEAD_RE, '').replace(FILLER_TAIL_RE, '').trim());
  }
  return [...out].filter(v => v.length >= 2);
}

// Soft skills and personal qualities ("Strong communication skills", "Attention to
// detail", "Self motivated") aren't scored: every candidate claims them, CVs rarely
// word them the advert's way, and counting them sank good matches to 0% (NEC Service
// Desk Analyst, 2026-10-20). Only real skills, tools and experience count.
const SOFT_SKILL_RE = /communicat|attention to detail|detail[- ]oriented|self[- ]?motivat|self[- ]?starter|team ?(player|work)|work(ing)? (well )?(under pressure|independently|on your own|as part of a team)|follow(ing)? (instructions|procedures|processes)|(take|taking) ownership|make decisions|decision[- ]making|flexib|adaptab|proactive|enthusias|positive attitude|can[- ]do|hard[- ]working|well[- ]organi[sz]ed|organi[sz]ational skills|time management|punctual|good timekeeping|interpersonal|problem[- ]solving|influencing|motivated|reliab|willing(ness)? to learn|eager to learn|initiative|integrity|professionalism|people skills/i;

// Normalise whatever the model returned into our {term, essential, alts} shape.
// Tolerates the old flat ["skill", ...] format and stray junk so a model drift
// can never crash scoring — it just degrades to unweighted, exact-match terms.
function normaliseKeywords(raw) {
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let term, essential = false, alts = [];
    if (typeof item === 'string') {
      term = item;
    } else if (item && typeof item === 'object') {
      term = item.term || item.keyword || item.skill || '';
      essential = !!(item.essential || item.required || item.mandatory);
      if (Array.isArray(item.alts)) alts = item.alts;
      else if (Array.isArray(item.synonyms)) alts = item.synonyms;
    }
    term = String(term || '').trim();
    if (term.length < 2 || term.length > 60) continue;
    if (SOFT_SKILL_RE.test(term)) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    alts = alts.filter(a => typeof a === 'string')
               .map(a => a.trim())
               .filter(a => a.length >= 2 && a.length <= 60);
    out.push({ term, essential, alts });
  }
  return out;
}

// Use the LLM to extract required skills from a JD, WITH acronym/synonym pairs
// and an essential/desirable flag — all in one call (no extra latency vs before).
// Returns an array of { term, essential, alts:[…] }.
async function extractJDKeywords(jdText, opts = {}) {
  const prompt = `Extract the key required skills, tools, technologies and qualifications from this job description.

For EACH requirement return an object with:
- "term": the skill/tool/qualification as written in the advert
- "essential": true if it is a must-have / mandatory requirement, false if merely desirable
- "alts": accurate equivalents that mean the SAME thing — acronym expansions, the acronym itself, and common synonyms. Include the acronym AND its full form as a pair (e.g. term "user acceptance testing" -> alts ["UAT"]; term "AD" -> alts ["Active Directory"]). Do NOT invent unrelated terms. For an experience-level requirement give the everyday wordings of that experience (e.g. term "1st line experience" -> alts ["first line", "1st line support", "service desk", "helpdesk", "IT support"]; term "customer service" -> alts ["customer support", "end-user support", "user support", "client support"]).

Leave out soft skills and personal qualities (communication, attention to detail, self-motivation, teamwork, following instructions, taking ownership, flexibility, problem solving); list only real skills, tools, technologies, qualifications and experience.

Take requirements from what the job needs the person to have or do. Never list: the job title itself, the company name, the location, the work pattern (remote, hybrid, on-site, full-time, part-time), the contract type or length (permanent, fixed term), the salary, checks and conditions of the job that a CV cannot show (age, right to work, visa or residency, DBS or background checks, safety boots, hi-vis or uniform, own transport, shifts or weekends, lifting or working in the cold, basic English or maths), the hiring website (Greenhouse, Lever, Workable and the like), or anything from the "About us" or company introduction text (for example a care home's nurses when the job is an office role). Mark at most 5 items essential: only what the advert says is required.

Return ONLY a valid JSON array of such objects, 10 to 20 items, most important first. No commentary.
Example:
[{"term":"Active Directory","essential":true,"alts":["AD","Entra ID","Azure AD"]},{"term":"user acceptance testing","essential":false,"alts":["UAT"]},{"term":"ITIL","essential":true,"alts":["IT service management","ITSM"]}]
${opts.federal ? `\n\nThis text is a U.S. federal "specialized experience" statement written as duties. Turn each duty into the short skill or experience it needs: 2 to 4 words, never a sentence, and give its everyday wordings as alts (e.g. "Providing technical Human Resource advice" -> term "HR advice", alts ["human resources advice", "HR guidance", "advise managers", "policy advice"]; "receiving, reviewing, documenting, or resolving IT help desk tickets" -> term "help desk tickets", alts ["service desk", "tickets", "incident tickets", "helpdesk"]). Use "HR" and "human resources" both where relevant. Mark a skill essential only if the statement requires it.` : ''}${opts.jobbank ? `\n\nThis is a Canada Job Bank advert built from standard job-description wording: "Duties" are generic task statements and "Requirements" are listed separately. Turn each duty into the short skill it needs: 2 to 4 words, never a sentence, with its everyday CV wordings as alts (e.g. "Respond to users experiencing difficulties with computer" -> term "user IT support", alts ["technical support", "troubleshooting", "help desk", "service desk", "resolving user issues"]; "Take vital signs" -> term "vital signs", alts ["observations", "obs", "patient monitoring"]). Mark essential ONLY the 3 or 4 duties that define this job and any required certificate or licence (e.g. "AZ licence", "CPR certificate"). Leave out education level, years of experience, languages and the "Desirable, not required" list: those are not skills to look for in the CV.` : ''}

JOB DESCRIPTION:
${focusJD(jdText, 3000)}`;

  // 10 to 20 JSON items: about 450 tokens, up to ~1300 for a long technical advert (measured).
  // 2000 leaves room without reserving the default 4096.
  const response = await llmChat(prompt, undefined, { maxTokens: 2000 });

  // Pull the first JSON array out of the response (greedy so nested objects survive)
  const jsonMatch = response.match(/\[[\s\S]*\]/);
  if (!jsonMatch) return [];

  try {
    const raw = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(raw)) return [];
    const kws = normaliseKeywords(raw);
    // Duty-written adverts (federal, Job Bank): match on word stems, not exact phrases.
    return opts.federal || opts.jobbank ? kws.map((k) => ({ ...k, loose: true })) : kws;
  } catch {
    return [];
  }
}

// Junk must-haves the AI still returns sometimes (seen Dec 2026): the job title itself, the
// company, the place, the work pattern or contract, the hiring site's own name. They are not
// skills, so a CV can never "have" them and they skipped good jobs for everyone.
const NOT_A_SKILL_RE = /^(remote|hybrid|on-?site|office[- ]based|in[- ]office|work from home|wfh|flexible working|full[- ]time|part[- ]time|permanent|temporary|temp|contract|fixed[- ]term( contract)?|ftc|\d+[- ]months?( fixed[- ]term| contract| ftc)?|maternity cover|immediate start|competitive salary|salary|benefits|uk|united kingdom|usa|united states|england|scotland|wales|london|greater london|manchester|birmingham|leeds|glasgow|edinburgh|bristol|liverpool|sheffield|newcastle|nottingham|cardiff|belfast|leicester|reading|cambridge|oxford|new york|san francisco|chicago|boston|austin|seattle|los angeles|greenhouse|lever|ashby|workable|pinpoint|recruitee|teamtailor|breezy|bamboohr|jobvite|smartrecruiters|workday|indeed|linkedin|reed)$/i;
// Checks the employer makes and conditions of the job, not skills: age, right to work, residency,
// DBS or background checks, work clothing and safety gear, own transport, availability, being
// able to lift or work in the cold, and basic English or maths. A CV never "has" them, so as
// must-haves they turned down good people (a warehouse operative with 2 years' experience was
// skipped for "18 years old", "safety boots" and "basic English skills").
const OTHER_LANG_RE = /\b(french|german|spanish|italian|dutch|polish|finnish|swedish|norwegian|danish|portuguese|arabic|mandarin|cantonese|chinese|japanese|korean|russian|turkish|welsh|urdu|hindi|punjabi|bengali|romanian|greek|hungarian|czech|ukrainian|farsi|somali|gujarati|tamil|bulgarian|lithuanian)\b/;
function notCvSkill(t) {
  if (/\b(1[6-9]|2[01]) ?(years? old|\+|or over|and over)\b|\b(aged?|over|at least) 1[6-9]\b/.test(t)) return true;
  if (/right to work|eligib\w* to (live|work)|work permit|\bvisa\b|\b(uk|permanent|british) residents?\b|resident in the uk|\bresidency\b|live and work in|citizenship|nominee director|identity verification/.test(t)) return true;
  if (/\bdbs\b|\bcrb\b|background (check|screening)|criminal record|\bdisclosure\b|\bvetting\b|\bbpss\b|credit check|references? check/.test(t)) return true;
  if (/safety (boots|shoes|footwear)|steel toe|\bhi ?vis\b|high ?visibility|\bppe\b|protective (clothing|equipment|gear)|work ?wear|uniform/.test(t)) return true;
  if (/own (transport|car|vehicle)|access to (a )?(car|vehicle)|commut/.test(t)) return true;
  if (/shift (work|patterns?|rota)|work(ing)? (weekends|nights|evenings|shifts|overtime)|weekend work|night shifts?|flexib\w* (to work|with hours|hours)/.test(t)) return true;
  if (/physical(ly)? (fit|fitness|demanding|active)|heavy lifting|able to lift|lift(ing)? up to|stand(ing)? for (long|extended)|on your feet|chilled (area|environment)|cold (area|environment|conditions)|(handle|handling) (pork|alcohol)|pork,? alcohol|fast paced environment|hands on( experience)?$|safety conscious/.test(t)) return true;
  if (/^(have |has )?(basic |good )?(numeracy|literacy|maths)( and (english|literacy|numeracy))?( skills)?$/.test(t)) return true;
  if (/\benglish\b/.test(t) && !OTHER_LANG_RE.test(t) && !/teach|tefl|tesol|celta|literature|qts|degree|gcse|a level|tutor/.test(t)) return true;
  return false;
}
const squash = (x) => String(x || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9+#]+/g, ' ').trim();
function cleanKeywords(kws, ctx = {}) {
  const title = squash(ctx.title), company = squash(ctx.company);
  const places = String(ctx.location || '').split(/[,/|;]| - /).map(squash).filter((x) => x.length >= 3);
  const out = kws.filter((k) => {
    const t = squash(k.term);
    if (!t || NOT_A_SKILL_RE.test(t) || notCvSkill(t)) return false;
    if (title && (t === title || (t.length >= 6 && title.length >= 6 && (t.includes(title) || title === t.replace(/ (role|position|job)$/, ''))))) return false;
    if (company && company.length >= 3 && (t === company || t.includes(company))) return false;
    if (places.some((p) => t === p)) return false;
    return true;
  });
  // A long wish list of "must-haves" can't all be required: only the first 5 count as such.
  let n = 0;
  return out.map((k) => (k.essential && ++n > 5 ? { ...k, essential: false } : k));
}

// Deterministically score the CV against the extracted keyword objects.
// Essential terms weigh 2x. A term is "found" when the CV contains it OR any of
// its accurate equivalents (semantic/acronym match). Returns:
//   { score 0-100, found:[terms], missing:[terms] }
// `missing` is a flat array of the ORIGINAL advert terms (strings), so the
// downstream addendum/weaving keeps working unchanged.
function computeScore(cvText, keywords) {
  if (!keywords.length) return { score: 0, found: [], missing: [] };
  const cvLower = cvText.toLowerCase();
  const found   = [];
  const missing = [];
  let matchedWeight = 0;
  let totalWeight   = 0;
  for (const kw of keywords) {
    const weight = kw.essential ? 2 : 1;
    totalWeight += weight;
    if (keywordCovered(cvLower, kw)) {
      matchedWeight += weight;
      found.push(kw.term);
    } else {
      missing.push(kw.term);
    }
  }
  return {
    score:   Math.round((matchedWeight / totalWeight) * 100),
    found,
    missing,
  };
}

// Full score: extract keywords (+ semantics) from JD via the LLM, then score.
// One LLM call per CV; subsequent boost iterations use rescoreCV (instant, no LLM).
// When the AI fails or reads no keywords (twice), this THROWS: callers retry the job
// later. It used to fall back to 85%, which let off-target jobs through (GitLab Backend
// Engineer roles reached Ready to send on 2026-10-20 with no keywords read).
// opts.federal: the text is a federal specialized experience statement (duties, not skills).
async function scoreCV(cvText, jdText, opts = {}) {
  let keywords = [];
  for (let attempt = 0; attempt < 2 && !keywords.length; attempt++) {
    keywords = await extractJDKeywords(jdText, opts);
  }
  keywords = cleanKeywords(keywords, opts);
  if (!keywords.length) throw new Error('no keywords read from the advert');

  const { score, found, missing } = computeScore(cvText, keywords);
  const essN = keywords.filter(k => k.essential).length;
  console.log(`  [Scorer] ${found.length}/${keywords.length} keywords matched (${essN} essential) → ${score}% (semantic)`);
  if (missing.length) {
    const preview = missing.slice(0, 8).join(', ');
    console.log(`  [Scorer] Missing: ${preview}${missing.length > 8 ? '…' : ''}`);
  }

  // allKeywords carries the full {term,essential,alts} objects so rescoreCV
  // stays consistent with the semantic/weighted model used here.
  return { score, missingKeywords: missing, allKeywords: keywords };
}

// How picky the match check is (Search preferences). A job passes when its overall match
// reaches "any", OR the CV covers at least "ess" percent of the advert's must-haves: missing
// nice-to-haves alone never skip a job (tailoring brings them forward). Meeting none of two or
// more must-haves always skips. Checked on the CV as written, before any keyword addendum.
// 2026-11-23: balanced eased (was 45/40) so more real fits get through; tailoring then brings
// the matching experience forward. Real mismatches still fail the must-have rule above.
const MATCH_LEVELS = { wide: { any: 35, ess: 30 }, balanced: { any: 40, ess: 34 }, strict: { any: 70, ess: 70 } };
function matchFit(cvText, allKeywords, level) {
  const L = MATCH_LEVELS[level] || MATCH_LEVELS.balanced;
  const kws = !allKeywords || !allKeywords.length ? [] : typeof allKeywords[0] === 'string' ? normaliseKeywords(allKeywords) : allKeywords;
  if (!kws.length) return { pass: true, score: 0, essOk: 0, essTotal: 0, reason: '' };
  const { score } = computeScore(cvText, kws);
  const cvLower = String(cvText || '').toLowerCase();
  const ess = kws.filter(k => k.essential);
  const essOk = ess.filter(k => keywordCovered(cvLower, k)).length;
  const many = ess.length >= 2;
  const pass = many && !essOk ? false : score >= L.any || (many && (essOk / ess.length) * 100 >= L.ess);
  const reason = pass ? '' : many ? `meets ${essOk} of ${ess.length} must-haves` : `${score}% match`;
  console.log(`  [Scorer] Fit (${level || 'balanced'}): ${score}%, must-haves ${essOk}/${ess.length} → ${pass ? 'pass' : 'skip'}`);
  return { pass, score, essOk, essTotal: ess.length, reason };
}

// Rescore after injecting keywords — deterministic, no LLM call.
// Uses the keyword objects from the original scoreCV call. Tolerates the old
// flat string[] form (older callers) by normalising first.
function rescoreCV(cvText, allKeywords) {
  if (!allKeywords || !allKeywords.length) return { score: 85, missingKeywords: [] };
  const keywords = typeof allKeywords[0] === 'string' ? normaliseKeywords(allKeywords) : allKeywords;
  const { score, missing } = computeScore(cvText, keywords);
  console.log(`  [Scorer] Rescore → ${score}%`);
  return { score, missingKeywords: missing };
}

// The tailored CV that is actually sent must match at least this share of the advert's keywords.
// Below it the application rarely gets a call, so the job is skipped (and the daily cap kept for
// better fits). Follows the user's "How close a match" setting.
// 2026-11-23: lowered (was 50/60/75). Tailoring reshapes the CV, it doesn't gatekeep: a job that
// passed the match check above is only dropped here when the tailored CV is still far off.
const SENT_FLOOR = { wide: 35, balanced: 45, strict: 70 };
const sentFloor = (level) => SENT_FLOOR[level] || SENT_FLOOR.balanced;

module.exports = { formsCovered, notCvSkill, scoreCV, rescoreCV, extractJDKeywords, computeScore, hasTerm, matchFit, cleanKeywords, MATCH_LEVELS, SENT_FLOOR, sentFloor };
