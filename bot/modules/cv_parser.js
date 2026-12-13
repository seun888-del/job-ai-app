/**
 * cv_parser.js
 * ─────────────────────────────────────────────────────────────────────────
 * Turns flat CV text (from pdf-parse / mammoth, optionally AI-tailored) into a
 * strict structured object:
 *
 *   {
 *     name, subtitle, contact,
 *     profile,                                   // single paragraph string
 *     experience: [ { title, company, dates, bullets:[...] } ],
 *     skills:     [ { label, items } ],
 *     education:  [ { title, detail } ],
 *     projects:   [ { title, dates, bullets:[...] } ],  // projects / extracurricular
 *   }
 *
 * The structured object is rendered by cv_pdf_writer.writeStructuredPDF into the
 * fixed reference layout. Because layout is driven from named fields — never from
 * re-parsed positioning — text can never bleed between sections.
 */

const MONTHS  = 'January|February|March|April|May|June|July|August|September|October|November|December';
const DATE_RE = new RegExp(`(?:${MONTHS}|\\d{1,2}/\\d{4})\\s*\\d{0,4}`, 'i');
const DATE_ANY = new RegExp(`(${MONTHS})\\s+\\d{4}|\\b(19|20)\\d{2}\\b|\\bPresent\\b|\\bCurrent\\b`, 'i');

// PDF text extraction (pdf-parse) frequently drops the space between a heading's
// words ("PROFESSIONALPROFILE") and between an acronym and the next word
// ("ITSupport", "NFUMutual"). Both broke parsing: jammed headings matched no
// section regex, so every section came back empty and the whole structured
// render fell back to the messy text path. Repair both up front.

// Jammed all-caps headings → spaced form (keyed by letters only, case-insensitive)
const JAMMED_HEADINGS = {
  PROFESSIONALPROFILE: 'PROFESSIONAL PROFILE', PERSONALPROFILE: 'PERSONAL PROFILE',
  CAREERPROFILE: 'CAREER PROFILE', EXECUTIVEPROFILE: 'EXECUTIVE PROFILE',
  PROFESSIONALSUMMARY: 'PROFESSIONAL SUMMARY', CAREERSUMMARY: 'CAREER SUMMARY',
  EXECUTIVESUMMARY: 'EXECUTIVE SUMMARY', PERSONALSUMMARY: 'PERSONAL SUMMARY',
  PERSONALSTATEMENT: 'PERSONAL STATEMENT', ABOUTME: 'ABOUT ME',
  WORKEXPERIENCE: 'WORK EXPERIENCE', PROFESSIONALEXPERIENCE: 'PROFESSIONAL EXPERIENCE',
  EMPLOYMENTHISTORY: 'EMPLOYMENT HISTORY', EMPLOYMENTEXPERIENCE: 'EMPLOYMENT EXPERIENCE',
  CAREERHISTORY: 'CAREER HISTORY', KEYPROJECTS: 'KEY PROJECTS',
  TECHNICALSKILLS: 'TECHNICAL SKILLS', KEYSKILLS: 'KEY SKILLS', CORESKILLS: 'CORE SKILLS',
  CORECOMPETENCIES: 'CORE COMPETENCIES', PROFESSIONALSKILLS: 'PROFESSIONAL SKILLS',
  ITSKILLS: 'IT SKILLS', EDUCATIONANDCERTIFICATIONS: 'EDUCATION AND CERTIFICATIONS',
  EDUCATIONCERTIFICATIONS: 'EDUCATION & CERTIFICATIONS', QUALIFICATIONS: 'QUALIFICATIONS',
};
// Letter-spaced headings ("K E Y  S K I L L S", from CV templates with wide letter spacing)
// come out of some PDF readers one letter per word. Join the letters back up; a wider gap
// marks a word break. Anything else is returned unchanged.
function despaceHeading(line) {
  const t = line.trim();
  if (!/^[A-Z&](?: {1,4}[A-Z&]){3,}$/.test(t)) return line;
  return t.split(/ {2,}/).map((w) => w.replace(/ /g, '')).join(' ');
}
// If a line is a jammed heading, return its spaced form; otherwise return it unchanged.
function normalizeHeading(line) {
  const key = line.trim().replace(/\s+/g, '').toUpperCase();
  return JAMMED_HEADINGS[key] || line;
}
// Re-insert a dropped space when an acronym (2+ caps) runs straight into a
// following Titlecase word: "ITSupport" → "IT Support", "NFUMutual" → "NFU
// Mutual", "ITTechnician" → "IT Technician". Safe for camelCase brand names
// (ServiceNow, McAfee, VMware, PowerShell) — they have no 2-capital run before a
// lowercase word, so they are left untouched. Also fixes the mixed-case "SaaS".
function repairSpacing(line) {
  return line
    // A first letter split off the word ("E nterprise"). Line start only, and never A or I.
    .replace(/^([B-HJ-Z]) ([a-z]{2,})/, '$1$2')
    // Require 2+ lowercase after the capital so a plural acronym ("SOPs", "PCs",
    // "IDs", "APIs") is NOT split into "SO Ps" — only a real following word
    // ("Support", "Mutual", "Technician") triggers the space.
    .replace(/([A-Z]{2,})([A-Z][a-z]{2,})/g, '$1 $2')
    .replace(/\bSaaS(?=[A-Z][a-z])/g, 'SaaS ');
}

// Section classification by heading text
const HEAD = {
  profile:    /\b(PROFESSIONAL PROFILE|PERSONAL PROFILE|CAREER PROFILE|EXECUTIVE PROFILE|PROFESSIONAL SUMMARY|CAREER SUMMARY|EXECUTIVE SUMMARY|PERSONAL SUMMARY|PERSONAL STATEMENT|OBJECTIVE|ABOUT ME|SUMMARY|PROFILE)\b/i,
  experience: /\b(WORK EXPERIENCE|PROFESSIONAL EXPERIENCE|EMPLOYMENT HISTORY|EMPLOYMENT EXPERIENCE|CAREER HISTORY|EXPERIENCE)\b/i,
  skills:     /\b(TECHNICAL SKILLS|KEY SKILLS|CORE SKILLS|CORE COMPETENCIES|PROFESSIONAL SKILLS|IT SKILLS|SKILLS)\b/i,
  education:  /\b(EDUCATION AND CERTIFICATIONS|EDUCATION & CERTIFICATIONS|EDUCATION|CERTIFICATIONS|QUALIFICATIONS|TRAINING)\b/i,
  projects:   /\b(KEY PROJECTS|PERSONAL PROJECTS|ACADEMIC PROJECTS|UNIVERSITY PROJECTS|SELECTED PROJECTS|RELEVANT PROJECTS|PROJECTS|EXTRA-?CURRICULAR ACTIVITIES|EXTRA-?CURRICULAR)\b/i,
  strengths:  /\b(CORE STRENGTHS|KEY STRENGTHS|STRENGTHS|CAREER HIGHLIGHTS|HIGHLIGHTS|KEY ACHIEVEMENTS|SELECTED ACHIEVEMENTS|ACHIEVEMENTS)\b/i,
};

// The same heading names as a whole line, any case ("Profile", "Work Experience:").
const HEAD_EXACT = Object.values(HEAD).map((re) => new RegExp(`^${re.source.replace(/\\b/g, '')}:?$`, 'i'));

// A line is a section heading when it is essentially all-caps with no lowercase, or when the
// whole line is a known heading name in any case (Word CVs usually write "Profile", "Experience").
function isHeadingLine(line) {
  const t = line.trim();
  if (t.length >= 5 && t.length <= 40 && /^[A-Z]/.test(t) && HEAD_EXACT.some((re) => re.test(t))) return true;
  if (t.length < 4 || t.length > 65) return false;
  if (/^\d/.test(t)) return false;
  if (t.includes('@') || t.includes('•')) return false;
  if (/[a-z]/.test(t)) return false;                 // any lowercase → not a heading
  if (t.replace(/[^A-Z]/g, '').length < 4) return false;
  return t.split(/\s+/).every(w => w.length >= 2);   // no stray single letters
}

function classifyHeading(line) {
  const t = line.trim();
  // Order matters: education regex contains "EDUCATION" which must win over generic
  // Projects before experience: "KEY PROJECTS" must not fall through to nothing.
  for (const key of ['profile', 'projects', 'experience', 'skills', 'education', 'strengths']) {
    if (HEAD[key].test(t)) return key;
  }
  return null;
}

function isBullet(line)  { return /^[••\-–—]\s/.test(line.trim()); }
function stripBullet(line) { return line.trim().replace(/^[••\-–—]\s*/, '').trim(); }

// Job header: "Title | Company   Date"  (pipe present + a date somewhere after it)
function parseJobHeader(line) {
  const t = line.trim();
  const pipe = t.indexOf('|');
  if (pipe < 1) return null;
  let title = t.slice(0, pipe).trim();
  let rest    = t.slice(pipe + 1).trim();
  if (!title || !rest) return null;
  // "Warehouse Operative - Amazon | Mar 2022 - Present": only dates after the pipe, so the
  // company is in front of it, after a dash, comma or "at".
  if (isDateLine(rest) || (DATE_TAIL.exec(rest) || {}).index === 0) {
    const sep = title.match(/,\s*| at | @ | – | — | - /);
    const company = sep ? title.slice(sep.index + sep[0].length).trim() : '';
    if (sep) title = title.slice(0, sep.index).trim();
    return { title, company, dates: rest.replace(/^[|\s]+/, '').replace(/\s{2,}/g, ' '), bullets: [] };
  }

  const dm = DATE_ANY.exec(rest);
  let company = rest, dates = '';
  const tail = DATE_TAIL.exec(rest);
  if (tail && tail.index > 0) {
    // "Kirkstall Homes  Mar 2022 – Present": the whole date range, short month names included.
    company = rest.slice(0, tail.index).trim().replace(/[|–—-]+$/, '').trim();
    dates = tail[1].trim();
  } else if (dm) {
    company = rest.slice(0, dm.index).trim().replace(/[|–—-]+$/, '').trim();
    dates   = rest.slice(dm.index).trim();
  }
  if (!company) return null;
  return { title, company, dates, bullets: [] };
}

// A line that is only a date range: "August 2024 to Present", "Jan 2020 - Mar 2022", "2019 – 2021".
// Some PDF readers put a role's dates on their own line instead of after the company.
const MONTH_ABBR = 'Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec';
function isDateLine(line) {
  const t = line.trim();
  if (!t || t.length > 60 || !/\b(19|20)\d{2}\b|\bPresent\b|\bCurrent\b/i.test(t)) return false;
  return t
    .replace(new RegExp(`\\b(${MONTHS}|${MONTH_ABBR})\\b\\.?`, 'gi'), '')
    .replace(/\b(19|20)\d{2}\b|\b\d{1,2}\/|\b(present|current|now|to|until|till|date)\b/gi, '')
    .replace(/[\s\-–—,./()]/g, '') === '';
}

// One-line role with no pipe, a very common CV layout:
//   "IT Support Analyst, Kirkstall Homes, Leeds (Mar 2022 - Present)"
//   "Service Desk Agent at Aire Valley Council, June 2020 to February 2022"
// Only when the line ENDS in a date range and the part before it splits into a short title and a
// company, so an ordinary sentence that mentions a year is never taken for a job.
const DATE_TAIL = new RegExp(`[\\s,(|]*((?:(?:${MONTHS}|${MONTH_ABBR})\\.?\\s+)?(?:19|20)\\d{2}\\s*(?:-|–|—|to|until)\\s*(?:(?:(?:${MONTHS}|${MONTH_ABBR})\\.?\\s+)?(?:19|20)\\d{2}|Present|Current|Now|Date))\\s*\\)?\\s*$`, 'i');
// One date after a separator, e.g. "Budget App | 2024" or "Hackathon (Mar 2023)". Needs |, comma, dash or ( so names like "Office 2019" stay whole.
const SINGLE_DATE_TAIL = new RegExp(`\\s*[|,(–—-]\\s*((?:(?:${MONTHS}|${MONTH_ABBR})\\.?\\s+)?(?:19|20)\\d{2})\\s*\\)?\\s*$`, 'i');
function parseInlineHeader(line) {
  const t = line.trim();
  if (t.length > 140 || isBullet(t) || /[.!?]$/.test(t)) return null;
  const m = DATE_TAIL.exec(t);
  if (!m || m.index < 3) return null;
  const head = t.slice(0, m.index).trim().replace(/[\s,|–—-]+$/, '');
  const sep = head.match(/,\s*| at | @ | – | — | - /);
  if (!sep) return null;
  const title = head.slice(0, sep.index).trim(), company = head.slice(sep.index + sep[0].length).trim();
  if (!title || !company || title.split(/\s+/).length > 8 || company.split(/\s+/).length > 10) return null;
  // Job titles and employers start with a capital ("Led the move to Windows 11, finished 2023 - 2024" is a sentence).
  if (!/^[A-Z0-9]/.test(title) || !/^[A-Z0-9]/.test(company)) return null;
  return { title, company, dates: m[1].replace(/\s{2,}/g, ' ').trim(), bullets: [] };
}

// "Stock Assistant, Tesco" with the dates on the next line: a short "Title, Company" (or
// "Title - Company", "Title at Company") line followed by a line that is only a date range.
function parseStackedHeader(line, next) {
  const t = line.trim();
  if (!next || !isDateLine(next) || t.length > 90 || isBullet(t) || /[.!?:;]$/.test(t) || DATE_ANY.test(t)) return null;
  const sep = t.match(/,\s*| at | @ | – | — | - /);
  if (!sep) return null;
  const title = t.slice(0, sep.index).trim(), company = t.slice(sep.index + sep[0].length).trim();
  if (!title || !company || title.split(/\s+/).length > 6 || company.split(/\s+/).length > 8) return null;
  if (!/^[A-Z0-9]/.test(title) || !/^[A-Z0-9]/.test(company)) return null;
  return { title, company, dates: '', bullets: [] };
}

function splitLines(cvText) {
  return cvText
    .replace(/\r/g, '')
    .replace(/\s*References available on request\.?\s*/gi, '')  // never keep this line
    .split('\n')
    .map(l => l.replace(/\s+$/,'').replace(/^\s+/,''))           // trim both ends but keep words
    .map(repairSpacing)                                         // fix extraction-glued words ("ITSupport" → "IT Support")
    .map(l => l.replace(/\s{2,}/g, m => m))                      // keep internal double-spaces (date sep)
    .filter((l, i, arr) => !(l === '' && arr[i - 1] === ''));    // collapse blank runs
}

function parseCV(cvText, opts = {}) {
  const lines = splitLines(cvText);
  const nonEmpty = lines.filter(l => l.trim().length > 0);

  // ── Header block: name / subtitle / contact ──────────────────────────────
  const name = (opts.overrideName || nonEmpty[0] || '').trim();

  // subtitle = first line after name that is NOT the contact line and not a heading
  let subtitle = '', contact = '', headerConsumed = 1;
  for (let i = 1; i < Math.min(nonEmpty.length, 5); i++) {
    const l = nonEmpty[i].trim();
    if (classifyHeading(l)) break;
    const looksContact = l.includes('@') || /\d{6,}/.test(l.replace(/\s/g, ''));
    if (looksContact && !contact) { contact = l; headerConsumed = i + 1; continue; }
    if (!subtitle && !looksContact) { subtitle = l; headerConsumed = i + 1; continue; }
    if (contact) break;
  }

  // ── Walk sections ────────────────────────────────────────────────────────
  const sections = {};       // key -> array of body lines
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const t = normalizeHeading(despaceHeading(lines[i].trim()));
    if (i < headerConsumed && !classifyHeading(t)) continue; // skip header lines
    if (isHeadingLine(t)) {
      const key = classifyHeading(normalizeHeading(t));
      current = key;
      if (key && !sections[key]) sections[key] = [];
      continue;
    }
    if (current && sections[current]) sections[current].push(lines[i]);
  }

  // ── Profile ──────────────────────────────────────────────────────────────
  const profile = (sections.profile || [])
    .map(l => l.trim()).filter(Boolean).join(' ')
    .replace(/\s{2,}/g, ' ').trim();

  // ── Experience ───────────────────────────────────────────────────────────
  const experience = [];
  let afterBlank = false; // Word CVs: each bullet is its own paragraph, with a blank line between
  const expLines = sections.experience || [];
  for (const [li, raw] of expLines.entries()) {
    const line = raw.trim();
    if (!line) { afterBlank = true; continue; }
    const newPara = afterBlank; afterBlank = false;
    if (isBullet(line)) {
      const role = experience[experience.length - 1];
      if (role) {
        // Plain lines before the first marked bullet may be the role's one-line summary.
        if (!role._marked) { role._marked = true; role._lead = role.bullets.length; }
        role.bullets.push(stripBullet(line));
      }
      continue;
    }
    const header = parseJobHeader(line) || parseInlineHeader(line) || parseStackedHeader(line, expLines[li + 1]);
    if (header) { experience.push(header); continue; }
    // The role's dates on their own line, before any of its bullets.
    const cur = experience[experience.length - 1];
    if (cur && !cur.dates && !cur.bullets.length && isDateLine(line)) { cur.dates = line.replace(/\s{2,}/g, ' '); continue; }
    // A body line under a role with NO bullet marker. Many CVs (and PDF text
    // extraction that drops the • glyph) render bullets as plain paragraphs, so
    // we must still capture them: start a NEW bullet when the previous one ended
    // a sentence (bullet boundary), otherwise treat it as a wrapped continuation.
    const last = experience[experience.length - 1];
    if (last) {
      const prev = last.bullets[last.bullets.length - 1];
      const endsSentence = prev && /[.!?]["'’)\]]?\s*$/.test(prev);
      // A new paragraph starting with a capital is a new bullet; a lowercase start is a wrapped line.
      if (!last.bullets.length || endsSentence || (newPara && /^[A-Z0-9]/.test(line))) {
        last.bullets.push(line);
      } else {
        last.bullets[last.bullets.length - 1] += ' ' + line;
      }
    }
  }
  // Collapse internal whitespace inside bullets
  for (const job of experience) job.bullets = job.bullets.map(b => b.replace(/\s{2,}/g, ' ').trim()).filter(Boolean);
  // A short sentence above the role's marked bullets ("Strategic operations partner for...") is its
  // summary, shown in italics under the job line like the template. Never made up: only the CV's own line.
  for (const job of experience) {
    const lead = job._marked ? job._lead : 0;
    delete job._marked; delete job._lead;
    if (lead < 1 || lead > 2 || job.bullets.length <= lead) continue;
    const sum = job.bullets.slice(0, lead).join(' ').replace(/\s{2,}/g, ' ').trim();
    if (sum.length > 320 || sum.split(/\s+/).length < 6) continue;
    job.summary = sum;
    job.bullets = job.bullets.slice(lead);
  }

  // ── Core strengths / highlights: a short bullet list, kept as written ─────
  const strengths = [];
  for (const raw of (sections.strengths || [])) {
    const line = raw.trim();
    if (!line) continue;
    const prev = strengths[strengths.length - 1];
    if (isBullet(line) || !prev || /[.!?]["'’)\]]?\s*$/.test(prev)) strengths.push(stripBullet(line));
    else strengths[strengths.length - 1] += ' ' + stripBullet(line);
  }
  for (let i = 0; i < strengths.length; i++) strengths[i] = strengths[i].replace(/\s{2,}/g, ' ').trim();

  // ── Skills ───────────────────────────────────────────────────────────────
  const skills = [];
  for (const raw of (sections.skills || [])) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([A-Z][A-Za-z0-9 ,&\/()+-]{1,40}):\s*(.+)$/);
    if (m) {
      skills.push({ label: m[1].trim(), items: m[2].trim() });
    } else if (skills.length) {
      // wrapped continuation of previous skill line
      skills[skills.length - 1].items += ' ' + line;
    } else {
      skills.push({ label: '', items: line });
    }
  }
  for (const s of skills) s.items = s.items.replace(/\s{2,}/g, ' ').trim();

  // ── Education ────────────────────────────────────────────────────────────
  const education = [];
  for (const raw of (sections.education || [])) {
    const line = raw.trim();
    if (!line) continue;
    // The base CV can carry an "Additional Skills & Competencies:" keyword dump
    // trailing the real qualifications. It reads as ATS keyword stuffing (and had
    // duplicates like "Communications skills, Communication skills"), so stop
    // here — it must never render as an education entry. Genuine JD keywords are
    // woven into KEY SKILLS by the tailor instead.
    if (/^additional\s+(skills|keywords|competenc)/i.test(line)) break;
    const isDetail = line.includes('|') || DATE_ANY.test(line) || /^[a-z]/.test(line);
    if (isDetail && education.length && !education[education.length - 1].detail) {
      education[education.length - 1].detail = line;
    } else {
      education.push({ title: line, detail: '' });
    }
  }

  // ── Projects (graduates' alternative to work history) ──────────────────────
  // A short line that is not a sentence starts a project; bullets and sentences describe it.
  const projects = [];
  for (const raw of (sections.projects || [])) {
    const line = raw.trim();
    if (!line) continue;
    const cur = projects[projects.length - 1];
    if (isBullet(line)) { if (cur) cur.bullets.push(stripBullet(line)); else projects.push({ title: stripBullet(line), dates: '', bullets: [] }); continue; }
    if (cur && !cur.dates && !cur.bullets.length && isDateLine(line)) { cur.dates = line.replace(/\s{2,}/g, ' '); continue; }
    const startsProject = line.length <= 90 && !/[.!?]["'’)\]]?$/.test(line) && /^[A-Z0-9]/.test(line);
    const prev = cur && cur.bullets[cur.bullets.length - 1];
    if (startsProject && (!cur || cur.bullets.length || !prev)) {
      const tail = DATE_TAIL.exec(line) || SINGLE_DATE_TAIL.exec(line);
      projects.push(tail && tail.index > 2
        ? { title: line.slice(0, tail.index).trim().replace(/[\s,|–—-]+$/, ''), dates: tail[1].trim(), bullets: [] }
        : { title: line, dates: '', bullets: [] });
    } else if (cur) {
      if (prev && !/[.!?]["'’)\]]?\s*$/.test(prev) && /^[a-z]/.test(line)) cur.bullets[cur.bullets.length - 1] += ' ' + line;
      else cur.bullets.push(line);
    }
  }
  for (const p of projects) p.bullets = p.bullets.map((b) => b.replace(/\s{2,}/g, ' ').trim()).filter(Boolean);

  return { name, subtitle, contact, profile, strengths, experience, skills, education, projects };
}

module.exports = { parseCV };
