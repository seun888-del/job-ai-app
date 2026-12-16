/**
 * cv_tailor_structured.js
 * ─────────────────────────────────────────────────────────────────────────
 * Tailors a parsed CV object (cv_parser.js) to a specific job description, then
 * hands the object to cv_pdf_writer.writeStructuredPDF for rendering.
 *
 * Tailoring rewrites the CV to read naturally to a recruiter (not just to pass
 * ATS keyword filters) while never inventing experience:
 *   • subtitle  → mirror the JD's job title
 *   • profile   → rewrite the summary into natural, role-targeted prose (truthful)
 *   • bullets   → SELECT the most relevant bullets per role, then rewrite each into
 *                 natural, outcome-led prose using the JD's terminology
 *   • skills    → reorder categories by JD relevance, then weave in any genuine
 *                 missing JD keywords that aren't fabricated
 *   • education / name / contact → untouched
 *
 * The anti-fabrication verifier guards every rewrite: any bullet or summary that
 * introduces a tool, number, certification, or claim absent from the candidate's
 * own CV is rejected and the original field is kept.
 *
 * Every step validates the LLM output and falls back to the original field on any
 * malformed or suspicious response, so a bad model reply can never corrupt the CV.
 */

const { llmAvailable, llmChat } = require('../../src/services/llm');
const { focusJD } = require('./jd_focus');

// Bullets per role by recency (UK/US recruiter guidance: 3 to 5 for recent roles, fewer for older
// ones, little or nothing for jobs over 10 years ago): latest job 5, then 4, then 3, older jobs 2,
// and a job that ended more than 10 years ago 1. The bullets kept are the ones that best match the
// advert, a bullet with a result (a number) is preferred, and every role keeps at least 1.
const BULLETS_BY_ROLE = [5, 4, 3];
const bulletCap = (roleIndex) => BULLETS_BY_ROLE[roleIndex] || 2;
// The year a role ended ("2016 to 2017" = 2017, "to Present" = this year), or null.
function roleEndYear(dates) {
  const d = String(dates || '');
  if (/present|current|now|to date/i.test(d)) return new Date().getFullYear();
  const ys = d.match(/\b(19|20)\d{2}\b/g);
  return ys ? +ys[ys.length - 1] : null;
}
const capFor = (role, i) => { const end = roleEndYear(role && role.dates); return end && new Date().getFullYear() - end > 10 ? 1 : bulletCap(i); };
// Bring the most relevant work forward, using only what the CV already has. Nothing is added
// and dates are never reordered:
//  1. Roles the person holds now (a side project or second job "to Present") are ordered by how
//     well they fit the advert, so a relevant current role isn't buried under an unrelated one.
//  2. If an earlier role (within 10 years) fits the advert clearly better than the role holding the
//     most bullets, the two swap bullet allowances. The total stays the same, so the length doesn't grow.
// Returns the roles in order and the bullet allowance for each.
const isCurrentRole = (role) => /present|current|now|to date/i.test(String(role && role.dates || ''));
function roleScore(role, jdSet) {
  const top = (role.bullets || []).map((b) => bulletJDScore(b, jdSet)).sort((a, z) => z - a).slice(0, 3);
  return top.reduce((n, x) => n + x, 0) + 2 * bulletJDScore(role.title || '', jdSet);
}
function relevantFirst(experience, jdSet) {
  const roles = [...(experience || [])];
  const score = new Map(roles.map((r) => [r, roleScore(r, jdSet)]));
  let lead = 0;
  while (lead < roles.length && isCurrentRole(roles[lead])) lead++;
  if (lead > 1) {
    const group = roles.slice(0, lead);
    const best = group.reduce((m, r) => (score.get(r) > score.get(m) ? r : m), group[0]);
    // Only move a role when it clearly fits better, so small differences don't shuffle the CV.
    if (best !== group[0] && score.get(best) >= score.get(group[0]) + 2) {
      roles.splice(roles.indexOf(best), 1); roles.unshift(best);
    }
  }
  const caps = roles.map((r, i) => capFor(r, i));
  const top = caps.indexOf(Math.max(...caps));
  let bestI = -1;
  roles.forEach((r, i) => { if (caps[i] > 1 && (bestI < 0 || score.get(r) > score.get(roles[bestI]))) bestI = i; });
  if (bestI >= 0 && bestI !== top) {
    const a = score.get(roles[bestI]), b = score.get(roles[top]);
    if (a >= b + 2 && a >= b * 1.5 && (roles[bestI].bullets || []).length > caps[bestI]) [caps[bestI], caps[top]] = [caps[top], caps[bestI]];
  }
  return { roles, caps };
}
// At most this many skills categories (the ones that match the advert best).
const MAX_SKILL_GROUPS = 4;
const MAX_SKILL_ITEMS = 12;
// Split on commas that aren't inside brackets ("endpoint protection (Sophos, McAfee)" is one item).
const trimItems = (g) => { const parts = String(g.items || '').split(/,\s*(?![^()]*\))/); return parts.length > MAX_SKILL_ITEMS ? { ...g, items: parts.slice(0, MAX_SKILL_ITEMS).join(', ') } : g; };
// A long original summary used as it is when the rewrite fails: keep its first sentences.
function shortProfile(p, maxWords = 90) {
  const sentences = String(p || '').replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+/g) || [String(p || '')];
  let out = '';
  for (const x of sentences) {
    const next = (out + ' ' + x).trim();
    if (out && next.split(/\s+/).length > maxWords) break;
    out = next;
  }
  return out || String(p || '');
}
const hasResult = (b) => /\d/.test(String(b).replace(/\b(19|20)\d{2}\b/g, ''));
const numbersIn = (t) => (String(t).match(/\d[\d,]*\.?\d*%?/g) || []).map((n) => n.replace(/,/g, ''));
const REFUSAL_RE = /\b(cannot|can't|i'm sorry|i am sorry|unable to|not able to|as an ai)\b/i;

// Empty CV clichés that read as filler to a recruiter — banned from every rewrite.
const CLICHE_BAN = 'Never add a result the CV does not already claim: no "improved", "increased", "reduced", "streamlined", "optimised", "enhanced", "boosted" or "significantly" unless the CV says so for that work, and never a percentage. Describe what the person did, in plain words. ' + 'Never use empty CV clichés such as "hardworking", "team player", "results-driven", "detail-oriented", "go-getter", "passionate", "self-starter", "dynamic", "proactive", "synergy", "proven ability", "proven track record" or "thought leader". Never use words that make a CV read as AI-written: "skilled in", "proficient in", "demonstrated", "leveraged", "spearheaded", "seamless", "robust", "fostered", "adept", "well-versed", "honed", "showcasing", "a wealth of", "extensive experience", "instrumental in", "pivotal", "meticulous", "orchestrated", "elevated", "empowered" or "cutting-edge". Write plainly, the way the candidate would, keeping their own phrasing where it already works. Vary how sentences start and how long they are: not every line should be "verb, task, result", and only mention a number where the CV gives that number. Use commas, never long dashes.';

// Stock AI phrasing and skill-level claims. A rewrite that uses one the candidate's own CV doesn't
// is rejected (their own words are always allowed). Same list as the website copy.
const AI_PHRASES = ['skilled in', 'skilled at', 'highly skilled', 'proficient', 'proficiency', 'demonstrated',
  'demonstrating', 'leverage', 'leveraged', 'leveraging', 'spearhead', 'spearheaded', 'spearheading', 'seamless',
  'seamlessly', 'robust', 'foster', 'fostered', 'fostering', 'adept', 'well-versed', 'well versed', 'honed',
  'showcase', 'showcasing', 'a wealth of', 'extensive experience', 'extensive knowledge', 'instrumental in',
  'pivotal', 'meticulous', 'orchestrated', 'elevated', 'empowered', 'cutting-edge', 'cutting edge', 'adept at',
  'expert in', 'expertise in', 'advanced knowledge', 'in-depth knowledge', 'deep knowledge', 'strong background',
  'keen eye', 'thrives', 'thrive', 'delve', 'navigate', 'navigating', 'tapestry', 'excels', 'excel at'];
function aiPhrasesIn(corpus, text) { return AI_PHRASES.filter((ph) => hasPhrase(text, ph, 'i') && !hasPhrase(corpus, ph, 'i')); }
// "PowerShell basics" in the CV must not become plain "PowerShell" skill in the rewrite.
function upgradedBasics(corpus, text) {
  const basic = new Set();
  for (const m of String(corpus).matchAll(/([A-Za-z0-9+#.]+(?: [A-Za-z0-9+#.]+)?) basics?\b/gi)) basic.add(m[1].split(' ').pop());
  for (const m of String(corpus).matchAll(/\bbasic (?:knowledge of |understanding of )?([A-Za-z0-9+#.]+)/gi)) basic.add(m[1]);
  if (/\bbasic/i.test(text)) return [];
  return [...basic].filter((x) => x.length > 2 && hasPhrase(text, x, 'i'));
}
const noLongDashes = (x) => String(x || '').replace(/\s*[\u2012-\u2015]\s*/g, ', ').replace(/,\s*,/g, ',');


// ── Subtitle ────────────────────────────────────────────────────────────────
// The advert's own job title, cleaned in code: "Linux Desktop Support Engineer (London UK
// office)" -> "Linux Desktop Support Engineer", "Senior Support Engineer II" -> "Senior Support
// Engineer". The AI version produced fragments like "Enterprise Service Desk".
function headlineFromJobTitle(jobTitle, fallback) {
  const t = String(jobTitle || '')
    .replace(/\s*[([].*?[)\]]\s*/g, ' ')
    .split(/\s+[-–—|]\s+/)[0]
    .replace(/\s+(I{1,3}|IV|[1-4])\s*$/, '')
    .replace(/\s{2,}/g, ' ').trim().replace(/[,;:]+$/, '');
  return t.length >= 3 && t.split(/\s+/).length <= 8 ? t : fallback;
}

// The headline never claims a level the CV doesn't show: "Senior IT Support Engineer" on the CV of
// someone who has only been an IT Support Technician reads as a claim to a recruiter. When the
// advert's title has a level word (Senior, Lead, Manager, Head...) that none of the person's own
// job titles has, the headline is their own latest job title instead.
const LEVEL_WORDS = /\b(senior|snr|sr|lead|principal|head|chief|director|manager|supervisor|team leader|vp|vice president)\b/gi;
function honestHeadline(headline, cv) {
  const levels = [...new Set((String(headline || '').match(LEVEL_WORDS) || []).map((w) => w.toLowerCase()))];
  if (!levels.length) return headline;
  const held = [cv.subtitle, ...((cv.experience || []).map((e) => e.title))].map((t) => String(t || '').toLowerCase()).join(' | ');
  if (levels.every((l) => new RegExp('\\b' + l + '\\b').test(held))) return headline;
  const own = String(((cv.experience || [])[0] || {}).title || cv.subtitle || '').replace(/\s*[([].*?[)\]]\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (own.length >= 3 && own.split(/\s+/).length <= 8) return own;
  return String(headline).replace(LEVEL_WORDS, ' ').replace(/\s{2,}/g, ' ').trim() || headline;
}

// ── Acronym + full name ───────────────────────────────────────────────────────
// Recruiters and ATS search for one form or the other ("CRM" or "Customer Relationship
// Management"). When the advert uses either form and the CV's skills have one, the other is added
// in brackets. Same skill, two spellings: nothing new is claimed.
const ACRONYM_PAIRS = [
  ['CRM', 'Customer Relationship Management'], ['ERP', 'Enterprise Resource Planning'], ['NVQ', 'National Vocational Qualification'],
  ['SQL', 'Structured Query Language'], ['KPI', 'Key Performance Indicator'], ['SLA', 'Service Level Agreement'],
  ['AD', 'Active Directory'], ['POS', 'Point of Sale'], ['EPOS', 'Electronic Point of Sale'], ['GDPR', 'General Data Protection Regulation'],
  ['HACCP', 'Hazard Analysis and Critical Control Points'], ['COSHH', 'Control of Substances Hazardous to Health'], ['PPE', 'Personal Protective Equipment'],
  ['DBS', 'Disclosure and Barring Service'], ['CPR', 'Cardiopulmonary Resuscitation'], ['QA', 'Quality Assurance'], ['UAT', 'User Acceptance Testing'],
  ['SEO', 'Search Engine Optimisation'], ['PPC', 'Pay Per Click'], ['VAT', 'Value Added Tax'], ['CSCS', 'Construction Skills Certification Scheme'],
  ['SIA', 'Security Industry Authority'], ['HGV', 'Heavy Goods Vehicle'], ['LGV', 'Large Goods Vehicle'], ['FLT', 'Forklift Truck'],
  ['WMS', 'Warehouse Management System'], ['CAD', 'Computer Aided Design'], ['LMS', 'Learning Management System'], ['SaaS', 'Software as a Service'],
  ['API', 'Application Programming Interface'], ['AWS', 'Amazon Web Services'], ['GCP', 'Google Cloud Platform'], ['EHR', 'Electronic Health Record'],
  ['SEN', 'Special Educational Needs'], ['EYFS', 'Early Years Foundation Stage'], ['IOSH', 'Institution of Occupational Safety and Health'],
  ['MDM', 'Mobile Device Management'], ['VPN', 'Virtual Private Network'], ['HR', 'Human Resources'], ['PA', 'Personal Assistant'],
];
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Pairs from the advert's keyword step (extension): a term or alt that is an acronym, with one
// that is two or more words.
function pairsFromKeywords(matched) {
  const out = [];
  for (const k of matched || []) {
    const forms = [k && k.term, ...((k && k.alts) || [])].map((f) => String(f || '').trim()).filter(Boolean);
    const ab = forms.find((f) => /^[A-Z][A-Za-z0-9&]{1,6}$/.test(f) && f.replace(/[^A-Z]/g, '').length >= 2);
    const full = forms.find((f) => f.split(/\s+/).length >= 2 && f.length <= 60 && !/[()]/.test(f));
    if (ab && full) out.push([ab, full]);
  }
  return out;
}
function pairAcronyms(skills, jdText, matched) {
  const jd = String(jdText || '');
  // One pair per acronym (the built-in list first); "Agreement" and "Agreements" are the same.
  const seen = new Set();
  const pairs = [...ACRONYM_PAIRS, ...pairsFromKeywords(matched)].filter(([ab]) => !seen.has(ab.toLowerCase()) && seen.add(ab.toLowerCase()));
  return (skills || []).map((g) => {
    let items = String(g.items || '');
    for (const [ab, full] of pairs) {
      const abRe = new RegExp('(^|[^A-Za-z0-9])' + escRe(ab) + '(?=$|[^A-Za-z0-9])');
      const fullRe = new RegExp('\\b' + escRe(full.replace(/s$/i, '')) + 's?\\b', 'i');
      if (!(abRe.test(jd) || fullRe.test(jd))) continue; // only what this advert asks for
      const hasAb = abRe.test(items), hasFull = fullRe.test(items);
      if (hasAb && !hasFull) items = items.replace(abRe, (m, pre) => `${pre}${ab} (${full})`);
      else if (hasFull && !hasAb) items = items.replace(fullRe, (m) => `${m} (${ab})`);
    }
    return items === g.items ? g : { ...g, items };
  });
}

// ── Licences and certificates first ───────────────────────────────────────────
// When the advert mentions a licence or certificate the CV already lists, the CV's own wording of
// it goes to the front of Core Strengths (or of the skills when there are no strengths), so it is
// seen in the first seconds. Only items already on the CV move; nothing is added.
const LICENCE_FAMILIES = [
  /driv(ing|er'?s?)\s+licen[cs]e/i, /\bcscs\b/i, /\bsia\b/i, /\bnvq\b/i, /\bcomptia\b/i, /\b(hgv|lgv|c\+e)\b|\bcat(egory)? c\b/i,
  /fork ?lift|\bflt\b|counterbalance|reach truck/i, /first aid/i, /food (hygiene|safety)/i, /\bdbs\b/i, /care certificate/i,
  /prince ?2/i, /\bitil\b/i, /\bcipd\b/i, /\baat\b/i, /\bacca\b|\bcima\b/i, /\bipaf\b|\bpasma\b|\bsmsts\b|\bsssts\b|\bcpcs\b/i,
  /\bnmc\b|\bhcpc\b/i, /\bcdl\b/i, /\bpmp\b/i, /\bccna\b/i, /aws certified|\baz-\d{3}\b|azure (fundamentals|administrator)/i,
];
function promoteLicences(out, cv, jdText) {
  const jd = String(jdText || '');
  const wanted = LICENCE_FAMILIES.filter((re) => re.test(jd));
  if (!wanted.length) return out;
  const items = [
    ...(cv.strengths || []),
    ...((cv.skills || []).flatMap((g) => String(g.items || '').split(/[,;•|]\s*(?![^()]*\))/))),
    ...((cv.education || []).map((e) => e.title)),
  ].map((t) => String(t || '').replace(/\s+/g, ' ').trim()).filter((t) => t.length >= 3 && t.length <= 70);
  const found = [];
  for (const re of wanted) {
    const it = items.find((t) => re.test(t));
    if (it && !found.some((f) => f.toLowerCase() === it.toLowerCase())) found.push(it);
  }
  if (!found.length) return out;
  const isFound = (t) => found.some((f) => f.toLowerCase() === String(t || '').trim().toLowerCase());
  if ((out.strengths || []).length) {
    out.strengths = [...found, ...out.strengths.filter((s) => !isFound(s))].slice(0, Math.max(4, found.length));
  } else if ((out.skills || []).length) {
    const g = out.skills[0];
    const rest = String(g.items || '').split(/,\s*(?![^()]*\))/).filter((t) => t.trim() && !isFound(t));
    out.skills = [{ ...g, items: [...found, ...rest].join(', ') }, ...out.skills.slice(1)];
  }
  return out;
}

// ── House style ─────────────────────────────────────────────────────────────
// One consistent style across original and reworded lines, so the CV never reads as
// half machine-written: capital first letter, no full stop at the end, UK spelling for UK users.
const US_TO_UK = [
  [/\b(standardi|optimi|prioriti|organi|utili|reali|speciali|recogni|summari|categori|centrali|customi|minimi|maximi|authori|digiti|moderni|stabili|visuali|synchroni|initiali|capitali|familiari|emphasi|criti)z(e|es|ed|ing|ation|ations)\b/gi, '$1s$2'],
  [/\b(colo|behavio|favo|hono|labo|neighbo)r(s|ed|ing)?\b/gi, '$1ur$2'],
  [/\bcenter(s|ed)?\b/gi, 'centre$1'],
  [/\bcatalog(s)?\b/gi, 'catalogue$1'],
  [/\benroll(s|ment)?\b/gi, 'enrol$1'],
];
function houseStyle(line, uk) {
  let t = String(line || '').trim().replace(/\s{2,}/g, ' ');
  t = t.replace(/\btroubleshooted\b/gi, (m) => (m[0] === 'T' ? 'Troubleshot' : 'troubleshot'));
  if (uk) for (const [re, to] of US_TO_UK) t = t.replace(re, to);
  t = t.replace(/[.;]+$/, '');
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}

// ── Professional summary ─────────────────────────────────────────────────────
// Rewrites the top-of-CV summary so it speaks to THIS job and reads naturally to
// a recruiter. Truthful: the same anti-fabrication verifier (see below) rejects
// any summary that introduces a tool/number/cert the CV doesn't already support,
// falling back to the original. Kept to a single paragraph for the layout.
// A plain, factual summary from the CV's own words, for a CV that has none.
function plainSummary(cv, out) {
  const head = String(cv.subtitle || (out.experience[0] && out.experience[0].title) || '').trim();
  const skills = [...new Set((out.skills || []).flatMap((g) => String(g.items || '').split(/\s*,\s*/)).map((x) => x.trim()).filter((x) => x && x.length < 40))].slice(0, 6);
  const titles = [...new Set(out.experience.map((j) => String(j.title || '').trim()).filter((t) => t && t.toLowerCase() !== head.toLowerCase()))].slice(0, 2);
  if (!head && !skills.length) return '';
  const list = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}` : a[0]);
  const parts = [`${head || 'Professional'}${skills.length ? ` with hands-on experience in ${list(skills)}` : ''}.`];
  if (titles.length) parts.push(`Background includes roles as ${list(titles)}.`);
  return parts.join(' ');
}

async function tailorProfile(profile, jobTitle, jdExcerpt, corpus, kwLine = '', employers = []) {
  // No summary on the CV (common on CVs built from a LinkedIn profile with no About section):
  // write one from the CV's own facts, under the same checks. A CV without one reads as unfinished.
  const fresh = !profile || profile.trim().length < 30;
  if (fresh && String(corpus || '').replace(/\s/g, '').length < 200) return profile;
  const prompt = `You are rewriting the professional summary at the top of a candidate's CV so it speaks directly to a specific job and reads naturally to a recruiter. Summarise ONLY what the CV already demonstrates — never inflate.

JOB TITLE: ${jobTitle}

JOB DESCRIPTION (excerpt):
${jdExcerpt}

CURRENT SUMMARY:
${fresh ? '(The CV has no summary yet. Write one from the work history, skills and education below.)' : profile}
${kwLine}
Write a NEW summary of 3 or 4 sentences, 60 to 90 words in total (about four lines on the page), that a recruiter for THIS job can take in at a glance:
1. Who they are for this role: their job title or specialism, years of experience and core area, in the CV's own words.
2. Their most relevant achievement for this job, from the CV below, with a real result or number if the CV gives one. Keep each result tied to what actually produced it in the CV.
3. The scope of their experience that this advert values: the kind of organisations, users, systems or scale from the CV.
4. Optionally, the strengths from the CV this advert asks for most. Not a list of every tool.
No "I", no first person, no bullet points, no buzzwords, no list of every tool they know.

${CLICHE_BAN}

Absolute rules:
- Use only facts in the CV. Do NOT invent or imply any tool, technology, sector, certification, metric, number, seniority, or years of experience the CV does not already state.
- Every number must appear in the CV exactly as written.
- One achievement per sentence, and do not name employers in the summary (the work history shows them).
- Each result stays with the job and the work that produced it: never put facts from two different jobs in one sentence ("supported X at one job, cutting Y by 35% at another" is wrong).
- Keep the CV's own verbs and seniority: supporting or administering users is not managing people. Never upgrade "supported" to "managed" or "led".
- Do not copy the advert's wording. Describe the candidate only in words their CV uses (plus the terms listed above, if any). The advert decides WHICH parts of the CV to lead with, never the words: if the advert says "white-glove support for executives" and the CV doesn't, don't say it.
Return ONLY the summary as a single paragraph — no label, no quotes, no commentary.

THE CANDIDATE'S CV (the only source of facts):
${String(corpus).slice(0, 6000)}`;
  let retryNote = '';
  const tries = fresh ? 5 : 3;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const raw = (await llmChat(prompt + retryNote, 30000)) || '';
      const para = matchCVCapitals(noLongDashes(raw).replace(/^\s*(summary|profile)\s*[:\-]\s*/i, '').replace(/\s*\n+\s*/g, ' ').replace(/^["']+|["']+$/g, '').trim(), corpus);
      const words = para.split(/\s+/).length;
      // A sentence naming two of their employers is mixing facts from different jobs.
      const mixed = (para.match(/[^.!?]+[.!?]*/g) || []).find((sen) => employers.filter((c) => c && c.length > 2 && sen.toLowerCase().includes(c.toLowerCase())).length > 1);
      const borrowed = borrowedAdvertWords(para, jdExcerpt, corpus + ' ' + jobTitle);
      // One or two stray advert words ("skilled") get a retry; the last attempt may keep them.
      // Three or more is the summary being written from the advert, never accepted.
      const tooMuchAdvert = borrowed.length >= 3 || (borrowed.length && attempt < tries - 1);
      const why = mixed ? 'mixes two jobs in one sentence' : words < 45 || words > 110 ? `${words} words` : REFUSAL_RE.test(para.slice(0, 120)) ? 'refusal' : introducesNewFacts(corpus, para) ? `new claim (${newFactsIn(corpus, para).join(', ')})` : aiPhrasesIn(corpus, para).length ? `AI-sounding (${aiPhrasesIn(corpus, para).join(', ')})` : upgradedBasics(corpus, para).length ? `raised skill level (${upgradedBasics(corpus, para).join(', ')})` : tooMuchAdvert ? `advert wording (${borrowed.join(', ')})` : '';
      if (!why) return para;
      console.log(`  [Tailor] Summary rewrite rejected: ${why}`);
      if (borrowed.length) retryNote = `\n\nYour last attempt copied these words from the advert that the CV never uses: ${borrowed.join(', ')}. Do not use them. Use the CV's own words.`;
      else retryNote = `\n\nYour last attempt was rejected (${why}). Write it again without that, using only what the CV says.`;
    } catch (_) {}
  }
  return fresh ? (profile || '') : shortProfile(profile);
}

// ── Bullet selection (per role) ──────────────────────────────────────────────
function parseIndexList(text, max) {
  // Pull the first JSON-ish array or any run of integers
  const nums = (String(text).match(/\d+/g) || []).map(n => parseInt(n, 10));
  const seen = new Set();
  const out = [];
  for (const n of nums) {
    if (n >= 0 && n < max && !seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

// ── Anti-fabrication verifier ────────────────────────────────────────────────
// A reworded bullet may rephrase for emphasis, but it must not introduce any
// tool, system, acronym, product, or number that wasn't in the candidate's own
// original bullets for that role. We extract the "significant" tokens (numbers,
// acronyms, CamelCase/product names, version-style tokens) from the reworded
// line and reject it if any aren't present in the originals.
// Single-word product/company names worth guarding (multi-cap names like
// ServiceNow / SharePoint are already caught structurally below).
const KNOWN_TECH_NAME = /^(azure|aws|gcp|jira|confluence|servicenow|salesforce|sharepoint|purview|intune|jamf|sccm|entra|defender|okta|tableau|qlik|zendesk|freshdesk|citrix|vmware|windows|macos|linux|ubuntu|powershell|python|oracle|sap|workday|sophos|mcafee|kaspersky|cisco|fortinet|crowdstrike|kubernetes|docker|terraform|splunk)$/i;
const ORDINAL_RE = /^\d+(st|nd|rd|th)$/i;

// "Significant" = things that would be a fabricated claim if invented: numbers/
// metrics (not ordinals), ALL-CAPS acronyms, CamelCase product names, tokens
// containing a digit, and known single-word product names. Plain capitalised
// words (sentence-leading verbs like "Delivered") are deliberately ignored.
function significantTokens(text) {
  const t = String(text);
  const out = new Set();
  // numbers / metrics, ignoring ordinals (1st, 2nd, 3rd …)
  for (const raw of (t.match(/\d[\d,]*\.?\d*%?(?:st|nd|rd|th)?/gi) || [])) {
    if (ORDINAL_RE.test(raw)) continue;
    // "3,000." at the end of a sentence is the number 3000, not "3000."
    out.add(raw.replace(/,/g, '').replace(/[.,]+$/, '').toLowerCase());
  }
  // identifiers: ALL-CAPS (2+), CamelCase, digit-containing
  for (const tok of (t.match(/\b([A-Z]{2,}|[A-Z][a-z]+(?:[A-Z][A-Za-z]*)+|[A-Za-z]*\d[A-Za-z0-9+]*)\b/g) || [])) {
    if (ORDINAL_RE.test(tok)) continue;
    out.add(tok.toLowerCase());
  }
  // known single-word product / company names
  for (const w of (t.match(/[A-Za-z][A-Za-z+]+/g) || [])) {
    if (KNOWN_TECH_NAME.test(w)) out.add(w.toLowerCase());
  }
  return out;
}

// Index the originals as a set of whole words + comma-stripped numbers, so a
// token only counts as "present" on a real word boundary (no "AD" ⊂ "academic").
function originalIndex(text) {
  const low = String(text).toLowerCase();
  const words = new Set(low.match(/[a-z0-9+#./-]+/g) || []);
  // Also index each word without trailing/leading punctuation, so a tool ending a
  // sentence ("...and ServiceNow.") still counts as present.
  for (const w of [...words]) words.add(w.replace(/^[./-]+|[./-]+$/g, ''));
  // And each part of a joined name, so 'AICPA-CIMA' or 'ISO/IEC' counts for 'AICPA' and 'CIMA'.
  for (const w of [...words]) for (const part of w.split(/[./-]+/)) if (part) words.add(part);
  for (const n of (low.match(/\d[\d,]*\.?\d*%?/g) || [])) words.add(n.replace(/,/g, ''));
  return words;
}

// Claims a recruiter takes at face value that the model likes to borrow from the
// advert: contact channels, sectors and work patterns. Rejected unless the CV says so.
const CLAIM_PHRASES = ['phone', 'telephone', 'live chat', 'face to face', 'in person', 'public sector',
  'private sector', 'financial services', 'healthcare', 'nhs', 'charity', 'retail', 'education',
  'hybrid', 'start-up', 'startup', 'agency'];
const hasPhrase = (text, p, flags) => new RegExp('(^|[^A-Za-z0-9])' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9])', flags).test(text);

// Result claims with no proof ("improved efficiency", "significantly reduced wait times")
// read as AI-written to recruiters and can't be backed up at interview. A rewrite may only
// claim a result the person's own words already claim: each family counts as present when
// any of its stems is in the original. "cut" is left out (a hairdresser cuts hair).
const RESULT_CLAIMS = [
  ['improv'], ['increas'], ['reduc', 'lower', 'decreas'], ['boost'], ['streamlin'],
  ['optimi[sz]'], ['enhanc'], ['significant', 'substantial', 'dramatic', 'considerabl', 'measurabl'],
  ['efficien'], ['maximi[sz]', 'minimi[sz]'], ['accelerat', 'faster', 'quicker'], ['drove', 'driving', 'drive'],
];
const stemIn = (text, s) => new RegExp('\\b' + s, 'i').test(text);
function newResultClaims(originalCorpus, reworded) {
  const out = [];
  for (const fam of RESULT_CLAIMS) {
    const used = fam.find((s) => stemIn(reworded, s));
    if (used && !fam.some((s) => stemIn(originalCorpus, s))) out.push(used.replace(/\[.*\]/, 'ise'));
  }
  return out;
}

// Capitalised words written mid-sentence ("supported Teams users in London") are
// names: they must appear in the CV with the same capitals ("teams" is not "Teams").
function midSentenceNames(text) {
  const out = new Set();
  for (const sentence of String(text).split(/(?<=[.!?:;])\s+/)) {
    sentence.split(/\s+/).forEach((w, i) => {
      const t = w.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
      if (i > 0 && /^[A-Z][a-z]/.test(t)) out.add(t);
    });
  }
  return out;
}

// The AI often writes a name the CV has with different capitals ("MacOS" for "macOS",
// "Servicenow" for "ServiceNow"). That's the same claim, so put the CV's spelling back
// instead of rejecting the rewrite. Only for names the CV writes with a capital somewhere:
// "Teams" for a CV that only says "teams" is a product claim and stays rejected.
function matchCVCapitals(text, corpus) {
  const forms = new Map();
  // Only names with a capital inside the word (macOS, ServiceNow, iOS, AICPA): a capital
  // first letter alone may just be the start of a sentence.
  for (const w of String(corpus).match(/[A-Za-z][A-Za-z0-9+#]*/g) || []) {
    if (/[A-Z]/.test(w.slice(1)) && !forms.has(w.toLowerCase())) forms.set(w.toLowerCase(), w);
  }
  return String(text).replace(/[A-Za-z][A-Za-z0-9+#]*/g, (w) => forms.get(w.toLowerCase()) || w);
}

// The tools, numbers, names and claims in `reworded` that the original text doesn't support.
function newFactsIn(originalCorpus, reworded) {
  const orig = originalIndex(originalCorpus);
  const out = [];
  for (const tok of significantTokens(reworded)) if (!orig.has(tok)) out.push(tok);
  for (const p of CLAIM_PHRASES) if (hasPhrase(reworded, p, 'i') && !hasPhrase(originalCorpus, p, 'i')) out.push(p);
  for (const name of midSentenceNames(reworded)) if (!hasPhrase(originalCorpus, name, '')) out.push(name);
  out.push(...newResultClaims(originalCorpus, reworded));
  return out;
}
function introducesNewFacts(originalCorpus, reworded) { return newFactsIn(originalCorpus, reworded).length > 0; }

// ── Borrowed advert wording ──────────────────────────────────────────────────
// A rewrite may only describe the person in their own CV's words. A word that is in the
// advert but nowhere in the CV ("white-glove", "executive", "responsive") was copied from
// the advert, even when it isn't a tool or a number, and reads as a claim they never made.
// Words the scorer matched to the CV (kw.corpus) and the job title are allowed.
const stemWord = (w) => {
  w = String(w).toLowerCase();
  for (const s of ['ations', 'ation', 'ments', 'ment', 'ings', 'ing', 'ers', 'er', 'ies', 'es', 'ed', 'ly', 's']) {
    if (w.length - s.length >= 4 && w.endsWith(s)) return s === 'ies' ? w.slice(0, -3) + 'y' : w.slice(0, -s.length);
  }
  return w;
};
function stemSet(text) {
  const set = new Set();
  for (const tok of String(text).toLowerCase().match(/[a-z][a-z'-]*[a-z]/g) || []) {
    set.add(stemWord(tok));
    for (const part of tok.split('-')) if (part) set.add(stemWord(part));
  }
  return set;
}
// Joining words carry no claim, wherever they came from.
const JOINING_WORDS = new Set('while whilst through throughout between among about without along alongside towards since until where whether which while both well'.split(' '));
function borrowedAdvertWords(rewrite, advert, ownWords) {
  const jd = stemSet(advert), own = stemSet(ownWords), out = [];
  for (const tok of new Set(String(rewrite).toLowerCase().match(/[a-z][a-z'-]*[a-z]/g) || [])) {
    if (tok.length < 4 || JD_STOPWORDS.has(tok) || JOINING_WORDS.has(tok)) continue;
    const parts = tok.includes('-') ? [tok, ...tok.split('-')] : [tok];
    if (parts.every((p) => p.length < 4 || own.has(stemWord(p)))) continue;
    if (parts.some((p) => p.length >= 4 && jd.has(stemWord(p)) && !own.has(stemWord(p)))) out.push(tok);
  }
  return out;
}

// ── JD keyword biasing ───────────────────────────────────────────────────────
// Common words that carry no signal when matching a bullet to a job advert.
const JD_STOPWORDS = new Set(
  ('the a an and or but to of in for with on at by from as is are be been being will would ' +
   'you your we our us they them their this that these those it its role job jobs work works working ' +
   'team teams within across including etc via using use used able ability who which what when where ' +
   'have has had do does did can could should would must may also more most other others any all such ' +
   'into over under out up down off per each both than then so if not no yes new good strong ' +
   'candidate applicant experience experienced skills skill responsibilities requirements essential ' +
   'desirable please apply application day days week weeks month months year years ideal successful')
    .split(/\s+/)
);

function jdKeywordSet(jdExcerpt) {
  const set = new Set();
  for (const w of (String(jdExcerpt).toLowerCase().match(/[a-z][a-z0-9+#.\-]{2,}/g) || [])) {
    if (!JD_STOPWORDS.has(w)) set.add(w);
  }
  return set;
}

// How many DISTINCT JD terms a bullet already contains (word-boundary matches).
function bulletJDScore(bullet, jdSet) {
  const seen = new Set();
  for (const w of (String(bullet).toLowerCase().match(/[a-z][a-z0-9+#.\-]{2,}/g) || [])) {
    if (jdSet.has(w)) seen.add(w);
  }
  return seen.size;
}

// Select the most relevant bullets for a role AND genuinely rewrite each into
// natural, recruiter-grade prose tuned to the JD — without ever adding facts the
// candidate didn't state (the anti-fabrication verifier below enforces this).
// No-AI path: the same recency cap, keeping the bullets that best match the advert, unchanged.
// Most job-relevant first; a bullet with a result always makes the cut.
function rankBullets(bullets, jdSet, roleIndex, capOverride) {
  const ranked = (bullets || []).map((b, i) => ({ b, i, s: bulletJDScore(b, jdSet) }))
    .sort((a, z) => z.s - a.s || a.i - z.i);
  const cap = Math.max(1, capOverride || bulletCap(roleIndex));
  const keep = ranked.slice(0, cap);
  for (const r of ranked.slice(cap)) {
    if (!hasResult(r.b)) continue;
    const drop = [...keep].reverse().find((k) => !hasResult(k.b));
    if (drop) keep.splice(keep.indexOf(drop), 1, r);
  }
  // Equally relevant bullets: the one with a number or result goes first.
  return keep.sort((a, z) => z.s - a.s || (hasResult(z.b) ? 1 : 0) - (hasResult(a.b) ? 1 : 0) || a.i - z.i).map((r) => r.b);
}

function pickBullets(bullets, jdText, roleIndex) {
  return rankBullets(bullets, jdKeywordSet((jdText || '').substring(0, 3000)), roleIndex);
}

// The advert's wording for a skill counts as truthful in a bullet only when that bullet
// already names the skill in some form ("AD" -> "Active Directory"). Terms the CV has
// elsewhere (the skills list) are NOT allowed into a bullet that never mentioned them:
// that is how "Windows Server" got planted into an unrelated SOP bullet.
// Only short, plain wording can be swapped in ("tickets" -> "incidents"): a long advert phrase
// reads as pasted in, and a product name ("Azure AD" for "Active Directory") is a different claim.
// Only plain advert words may be swapped in: no product or tool names. A capitalised word
// or an acronym ("Kandji", "MDM") is a name the CV must already show, not a swap.
const swappable = (f) => f.split(/\s+/).length <= 3 && significantTokens(f).size === 0 && !/\b[A-Z][a-z]|\b[A-Z]{2,}\b/.test(f);
function bulletCorpus(orig, matched) {
  const forms = [];
  for (const k of matched || []) {
    const all = [k.term, ...(k.alts || [])].filter(Boolean);
    if (all.some((f) => hasPhrase(orig, f, 'i'))) forms.push(...all.filter(swappable));
  }
  return orig + (forms.length ? '  ' + forms.join('  ') : '');
}

// Why a reworded bullet isn't safe to use, or '' when it is.
function unsafeRewrite(orig, rw, matched, jd = '', cvCorpus = '') {
  if (!rw) return 'missing';
  const ow = orig.split(/\s+/).length, rwW = rw.split(/\s+/).length;
  if (rwW > Math.max(ow + 6, Math.round(ow * 1.3))) return 'longer';
  // Tightening a long bullet to one line is fine; cutting it to a fragment is not.
  if (rwW < Math.min(ow, Math.round(ow * (ow > 30 ? 0.5 : 0.6)))) return 'lost detail';
  const nums = numbersIn(rw);
  if (numbersIn(orig).some((n) => !nums.includes(n))) return 'dropped a result';
  // Every tool or name the bullet had must still be there (tightening only cuts filler).
  const kept = significantTokens(rw);
  const lost = [...significantTokens(orig)].filter((t) => !kept.has(t) && !new RegExp('\\b' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(rw));
  if (lost.length) return `dropped ${lost.slice(0, 3).join(', ')}`;
  const pasted = (matched || []).flatMap((k) => [k.term, ...(k.alts || [])]).find((f) => f && f.split(/\s+/).length > 3 && hasPhrase(rw, f, 'i') && !hasPhrase(orig, f, 'i'));
  if (pasted) return `pasted advert phrase (${pasted})`;
  const added = newFactsIn(bulletCorpus(orig, matched), rw);
  if (added.length) return `new claim (${added.join(', ')})`;
  const ai = aiPhrasesIn(bulletCorpus(orig, matched) + '  ' + cvCorpus, rw);
  if (ai.length) return `AI-sounding (${ai.join(', ')})`;
  const up = upgradedBasics(bulletCorpus(orig, matched) + '  ' + cvCorpus, rw);
  if (up.length) return `raised skill level (${up.join(', ')})`;
  // Words from anywhere in their CV are theirs; only words the whole CV never uses count as borrowed.
  const borrowed = jd ? borrowedAdvertWords(rw, jd, bulletCorpus(orig, matched) + '  ' + cvCorpus) : [];
  return borrowed.length ? `advert wording (${borrowed.join(', ')})` : '';
}

async function selectAndRewordBullets(role, jdExcerpt, roleIndex = 0, kw = {}, cap = null) {
  const bullets = role.bullets || [];
  if (!bullets.length) return bullets;

  // The candidate's own bullets, most job-relevant first. Selection never changes wording.
  const ordered = rankBullets(bullets, jdKeywordSet(jdExcerpt), roleIndex, cap || capFor(role, roleIndex));
  const indexed = ordered.map((b, i) => `[${i + 1}] ${b}`).join('\n');

  const prompt = `You are lightly editing a candidate's CV bullet points for one specific job. These are their real words and a recruiter should still recognise them as such. Most bullets need little or no change.

JOB DESCRIPTION (excerpt):
${jdExcerpt}

ROLE: ${role.title} at ${role.company}
ORIGINAL BULLETS:
${indexed}
${kw.line || ''}
For each bullet, in order, return exactly one line:
- If the bullet already reads well for this job, return it UNCHANGED.
- Otherwise make the smallest edit that helps: swap a word for the advert's word when it means exactly the same thing the bullet already says (e.g. "tickets" -> "incidents"), or move the part that matters most to this job to the front.
- If a bullet states a number or result but buries it at the end, lead with the result when that reads naturally ("Handled 40 calls a day as first point of contact..." not "First point of contact, handling 40 calls a day"). Use only the number already in the bullet.
- Keep every bullet to at most two lines, about 30 words. If it is longer, tighten it: cut filler words and repetition, but keep every tool, number and result it has. Never make it vaguer.
- Never add a tool, system, skill, sector, number or claim the bullet itself doesn't state, even if the candidate has it elsewhere.
- Don't copy the advert's descriptive words into a bullet ("white-glove", "executive", "fast-paced"). Only the listed terms may be swapped in.
- Past tense for past roles; plain, natural English; no buzzwords.

${CLICHE_BAN}

Return exactly ${ordered.length} lines, one per bullet, each starting with "- ". No numbering, no commentary.`;

  try {
    const out = await llmChat(prompt, 30000);
    if (REFUSAL_RE.test(out.slice(0, 120))) throw new Error('refusal');
    const lines = out.split('\n')
      .map(l => l.replace(/^\s*(?:\[\d+\]|[-•*]|\d+[.)])\s*/, '').trim())
      .filter(l => l.length > 15);
    // One edit per original, in order. An edit that is missing, longer, vaguer, drops a
    // result or adds anything the bullet didn't say is replaced by the original bullet.
    const reverted = [];
    const result = ordered.map((orig, i) => {
      if (lines[i]) lines[i] = matchCVCapitals(lines[i], bulletCorpus(orig, kw.matched));
      const why = unsafeRewrite(orig, lines[i], kw.matched, jdExcerpt, kw.cvCorpus || '');
      if (!why) return lines[i];
      reverted.push(why); return orig;
    });
    if (reverted.length) console.log(`  [Tailor] ${role.company}: kept ${reverted.length} original bullet(s) (${reverted.join('; ')})`);
    return result;
  } catch (_) {}
  // Fallback: every original bullet, most job-relevant first, unmodified.
  return ordered;
}

// ── Skills: reorder by JD relevance, then weave missing keywords ─────────────
async function reorderSkills(skills, jdExcerpt) {
  if (skills.length <= 2) return skills;
  const labels = skills.map((s, i) => `[${i}] ${s.label || s.items.slice(0, 30)}`).join('\n');
  const prompt = `Reorder CV skill categories so the most relevant to this job appear first.

JOB DESCRIPTION (excerpt):
${jdExcerpt}

SKILL CATEGORIES:
${labels}

Return ONLY the category numbers in your recommended order as a JSON array, e.g. [3, 0, 1, 2]. Include every number exactly once. No other text.`;
  try {
    const out = await llmChat(prompt, 30000);
    if (REFUSAL_RE.test(out.slice(0, 120))) throw new Error('refusal');
    const idx = parseIndexList(out, skills.length);
    if (idx.length === skills.length) return idx.map(i => skills[i]);
  } catch (_) {}
  return skills;
}

// Certifications / qualifications — NEVER weave these in. Claiming a cert the
// candidate doesn't hold is fabrication, not tailoring.
const CERT_RE = /\b(prince ?2|itil|pmp|prince2|cissp|comptia|a\+|network\+|security\+|mcsa|mcse|mcp|ccna|ccnp|ccie|ceh|cisa|cism|togaf|scrum master|psm|csm|safe agilist|six sigma|aws certified|azure certified|gcp certified|certified|certification|chartered|bachelor|master'?s|mba|diploma|nvq|btec|hnd|gcse|a-?level|degree|qualified|accredited)\b/i;

// Generic business / department / soft-skill words — look wrong dumped on a tools
// list and aren't concrete, verifiable skills.
const DOMAIN_BLOCK = new Set([
  'finance','financial','accounting','accountancy','marketing','sales','hr','human resources',
  'legal','procurement','logistics','operations','compliance','audit','payroll','recruitment',
  'administration','administrative','management','leadership','communication','communications',
  'stakeholder','stakeholders','budget','budgeting','strategy','strategic','governance','planning',
  'analysis','business','teamwork','collaboration','organisation','organization','negotiation',
  'presentation','customer service','problem solving','time management','attention to detail',
]);

// Tech tokens that mark a keyword as a genuine tool/technology worth weaving.
const TECH_HINT = /\b(sql|api|cloud|server|network|directory|azure|aws|gcp|google cloud|power\s?(bi|apps|automate|platform)|share\s?point|sharepoint|purview|microsoft|m365|office 365|365|intune|jamf|vpn|dns|dhcp|tcp\/ip|saas|itsm|servicenow|sccm|entra|defender|exchange|teams|outlook|active directory|okta|crowdstrike|tableau|qlik|jira|confluence|zendesk|freshdesk|salesforce|workspace|windows|macos|linux|vmware|citrix|hyper-?v|powershell|bash|python|endpoint|firewall|antivirus|backup|o365|onedrive)\b/i;

function isWeavable(kw, cvText) {
  const k = kw.trim();
  if (k.length < 2 || k.length > 40) return false;
  if (/[|?]/.test(k)) return false;
  if (CERT_RE.test(k)) return false;                       // no certifications
  const low = k.toLowerCase();
  if (DOMAIN_BLOCK.has(low)) return false;                 // no generic domain words
  if (low.split(/\s+/).length > 3) return false;           // no long phrases / responsibilities
  // Only skills the candidate's own CV already mentions (e.g. a tool named in a bullet
  // but missing from the skills list). Adding an advert tool they never used would be
  // a made-up claim, and Job-AI promises it only rewords what is in the CV.
  return !!cvText && hasPhrase(cvText, k, 'i');
}

// Pick the existing skills category that best fits the keywords (tool/SaaS-ish
// categories preferred); -1 means "make a new Additional Tools category".
function pickCategoryIndex(skills, keywords) {
  const kwTokens = new Set(keywords.join(' ').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  let best = -1, bestScore = 0;
  skills.forEach((s, i) => {
    const text = ((s.label || '') + ' ' + s.items).toLowerCase();
    let score = 0;
    for (const t of kwTokens) if (t.length >= 3 && text.includes(t)) score++;
    if (/tool|software|saas|application|platform|system|technolog/i.test(s.label || '')) score += 1;
    if (score > bestScore) { bestScore = score; best = i; }
  });
  return best;
}

// Weave only genuine, tool-like JD keywords into a sensible category — never
// certifications, never off-domain/soft words, capped to stay credible.
function weaveKeywordsIntoSkills(skills, missingKeywords, cvFullText) {
  if (!skills.length || !missingKeywords || !missingKeywords.length) return skills;
  const seen = new Set();
  const add = missingKeywords
    .filter(k => typeof k === 'string')
    .map(k => k.trim())
    .filter(k => isWeavable(k, cvFullText))
    // not already shown anywhere in the skills section
    .filter(k => !skills.some(s => s.items.toLowerCase().includes(k.toLowerCase())))
    .filter(k => { const l = k.toLowerCase(); if (seen.has(l)) return false; seen.add(l); return true; })
    .slice(0, 4);
  if (!add.length) return skills;

  const idx = pickCategoryIndex(skills, add);
  if (idx >= 0) {
    const target = skills[idx];
    target.items = `${target.items.replace(/[.,\s]+$/, '')}, ${add.join(', ')}`;
  } else {
    skills.push({ label: 'Additional Tools', items: add.join(', ') });
  }
  console.log(`  [Tailor] Wove ${add.length} keyword(s): ${add.join(', ')}`);
  return skills;
}

// ── Main ─────────────────────────────────────────────────────────────────────
// opts.matchedKeywords: the advert's keywords this CV already covers ({term, essential, alts}),
// from cv_scorer. The rewrites use their exact wording so the CV matches the advert's phrasing.
async function tailorStructured(cv, jobTitle, jdText, missingKeywords = [], cvFullText = '', opts = {}) {
  // Deep-ish clone so we never mutate the caller's base object
  const out = {
    name: cv.name,
    subtitle: cv.subtitle,
    contact: cv.contact,
    profile: cv.profile,
    strengths: [...(cv.strengths || [])],
    experience: (cv.experience || []).map(j => ({ ...j, bullets: [...(j.bullets || [])] })),
    skills: (cv.skills || []).map(s => ({ ...s })),
    education: (cv.education || []).map(e => ({ ...e })),
    projects: (cv.projects || []).map(p => ({ ...p, bullets: [...(p.bullets || [])] })),
  };

  const uk = opts.uk !== false;
  const style = (t) => {
    out.subtitle = honestHeadline(headlineFromJobTitle(jobTitle, cv.subtitle), cv);
    out.profile = out.profile ? houseStyle(out.profile, uk) + '.' : out.profile;
    // Core strengths: the 4 that fit the advert best.
    out.strengths = rankBullets(out.strengths, jdKeywordSet(focusJD(jdText, 3000)), 0).slice(0, 4).map((s) => houseStyle(s, uk));
    promoteLicences(out, cv, jdText);
    out.skills = pairAcronyms(out.skills, jdText, opts.matchedKeywords);
    for (const role of out.experience) role.bullets = role.bullets.map((b) => houseStyle(b, uk));
    // Projects: the ones that fit the advert first (max 3), their own words, best bullets first.
    const pset = jdKeywordSet(focusJD(jdText, 3000));
    out.projects = out.projects
      .map((p, i) => ({ p, i, s: bulletJDScore([p.title, ...p.bullets].join(' '), pset) }))
      .sort((a, z) => z.s - a.s || a.i - z.i).slice(0, 3)
      .map(({ p }) => ({ ...p, bullets: rankBullets(p.bullets, pset, 1, 3).map((b) => houseStyle(b, uk)) }));
    return t;
  };

  if (!await llmAvailable()) {
    console.log('  [Tailor] AI unavailable: keeping the CV as written, no JD tailoring');
    const set0 = jdKeywordSet((jdText || '').substring(0, 3000));
    const rf0 = relevantFirst(out.experience, set0);
    out.experience = rf0.roles;
    out.experience.forEach((role, i) => { role.bullets = rankBullets(role.bullets, set0, i, rf0.caps[i]); });
    return style(out);
  }

  const jd = focusJD(jdText, 3000);
  const matched = (opts.matchedKeywords || []).filter((k) => k && k.term)
    .sort((a, z) => (z.essential ? 1 : 0) - (a.essential ? 1 : 0)).slice(0, 12);
  const kw = matched.length ? {
    line: `\nTERMS FROM THE ADVERT THAT THE CANDIDATE GENUINELY HAS (most important first). Wherever the original text means the same thing, you may use these words instead so the CV matches the advert's wording:\n${matched.filter((k) => k.term.split(/\s+/).length <= 3).map((k) => k.term).join(', ')}\n`,
    corpus: matched.map((k) => [k.term, ...(k.alts || [])].filter(swappable).join(' ')).join('  '),
    matched,
  } : {};
  // An extra job type the user chose (job_types.js): a different kind of job from their own, so
  // the summary and bullets lead with transferable skills and never claim the job title.
  if (opts.transferable) {
    kw.line = (kw.line || '') + `\nCAREER MOVE: this job is a different kind of role from the candidate's own. Bring forward the real experience that carries over to it (targets, clients, organising, communication and the like). Never say or imply the candidate has worked as a ${jobTitle} or held that job title.`;
  }

  // 1b. Professional summary — natural, recruiter-facing rewrite. The corpus is
  //     the WHOLE CV so the summary may legitimately reference real skills/tools
  //     from any section; the verifier still blocks anything the CV can't support.
  const corpus = [
    cv.profile || '',
    ...(cv.strengths || []),
    ...out.experience.flatMap(j => [j.title, j.company, ...(j.bullets || [])]),
    ...out.skills.map(s => `${s.label || ''} ${s.items || ''}`),
    cv.subtitle || '',
    kw.corpus || '',
  ].join('  ');
  kw.cvCorpus = corpus;
  out.profile = await tailorProfile(cv.profile, jobTitle, jd, corpus, kw.line || '', out.experience.map((j) => String(j.company || '').split(/[,(|]/)[0].trim()));
  // Still no summary (a CV without one, and every AI draft failed the checks): a plain one made
  // only from the CV's own headline, job titles and skills. Never invented, never left blank.
  if (!String(out.profile || '').trim()) out.profile = plainSummary(cv, out);
  console.log(`  [Tailor] Summary ${out.profile === cv.profile ? 'kept original' : 'rewritten to JD'}`);

  // 2. Bullets — select most relevant per role AND lightly reword to the JD,
  //    rejecting any rewrite that introduces a new fact (sequential = rate-limit safe)
  const rf = relevantFirst(out.experience, jdKeywordSet(jd));
  if (rf.roles[0] !== out.experience[0]) console.log(`  [Tailor] Moved "${rf.roles[0].title}" to the top of current roles (best fit)`);
  out.experience = rf.roles;
  for (const [i, role] of out.experience.entries()) {
    role.bullets = await selectAndRewordBullets(role, jd, i, kw, rf.caps[i]);
  }
  console.log(`  [Tailor] Bullets selected + lightly reworded for ${out.experience.length} role(s)`);

  // 3. Skills — reorder then weave missing keywords
  out.skills = await reorderSkills(out.skills, jd);
  out.skills = weaveKeywordsIntoSkills(out.skills, missingKeywords, cvFullText || cv.profile + ' ' + JSON.stringify(cv)).slice(0, MAX_SKILL_GROUPS).map(trimItems);
  console.log('  [Tailor] Skills reordered + keywords woven');

  style(out);
  console.log(`  [Tailor] Headline → "${out.subtitle}"`);
  return out;
}

// Plain text of a tailored CV object, so it can be scored exactly as the employer will read it.
function structuredText(t) {
  return [t.subtitle, t.profile, ...(t.strengths || []),
    ...(t.experience || []).flatMap((j) => [j.title, j.company, j.summary, ...(j.bullets || [])]),
    ...(t.skills || []).map((s) => `${s.label || ''} ${s.items || ''}`),
    ...(t.education || []).map((e) => Object.values(e || {}).filter((v) => typeof v === 'string').join(' ')),
    ...(t.projects || []).flatMap((p) => [p.title, ...(p.bullets || [])]),
  ].filter(Boolean).join('\n');
}

module.exports = { honestHeadline, pairAcronyms, promoteLicences, tailorStructured, structuredText, _test: { relevantFirst, borrowedAdvertWords, matchCVCapitals, houseStyle, headlineFromJobTitle, unsafeRewrite, rankBullets, introducesNewFacts, isWeavable, significantTokens, originalIndex, midSentenceNames, hasPhrase, CLAIM_PHRASES } };
