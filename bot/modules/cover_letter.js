const { llmAvailable, llmChat } = require('../../src/services/llm');
const { focusJD } = require('./jd_focus');
const cfg = require('../config');

const AVAILABILITY_LABEL = {
  'immediately': null,
  '1week':   '1 week notice',
  '2weeks':  '2 weeks notice',
  '1month':  '1 month notice',
  '2months': '2 months notice',
  '3months': '3 months notice',
};

// "...Research Ltd. please allow me..." -> "...Research Ltd. Please allow me...": a sentence never
// starts lower case (but "e.g. the", "i.e. a", "etc. and" are left alone).
function fixSentenceCaps(text) {
  return String(text || '').replace(/([.!?])(\s+)([a-z])/g, (m, p, sp, c, at, all) => {
    const word = (all.slice(0, at).match(/(\S+)$/) || ['', ''])[1].toLowerCase();
    return /^(e\.g|i\.e|etc|vs|approx|incl)$/.test(word) ? m : `${p}${sp}${c.toUpperCase()}`;
  });
}

// Skills the advert asks for that the CV does not show (from the scorer). A letter that names one
// would claim experience the person doesn't have, so it is rewritten once without them.
function claimsMissing(letter, missing) {
  const low = String(letter || '').toLowerCase();
  return (missing || []).map((k) => String(k && k.term ? k.term : k || '').trim())
    .filter((k) => k.length >= 2 && k.length <= 40 && !/[?|]/.test(k))
    .filter((k) => new RegExp('(^|[^a-z0-9])' + k.toLowerCase().replace(/[.*+?^${}()[\]\\]/g, '\\$&') + '($|[^a-z0-9])').test(low));
}

// opts.transferable: a different kind of job from the candidate's own (an extra job type they
// chose). The letter leads with transferable skills the CV shows and never implies they have
// done this job before.
async function generateCoverLetter(jobTitle, company, jobDescription, cvText, missing = [], opts = {}) {
  if (!await llmAvailable()) return null;

  const { firstName, lastName, yearsExperience, availability, experienceLevel } = cfg.APPLICANT;
  const fullName  = [firstName, lastName].filter(Boolean).join(' ') || 'The applicant';
  const yearsText = yearsExperience > 0 ? `${yearsExperience} years of` : 'extensive';
  const levelNote = experienceLevel ? ` (${experienceLevel} level)` : '';
  const availNote = AVAILABILITY_LABEL[availability || 'immediately']
    ? `\nNOTICE PERIOD: ${AVAILABILITY_LABEL[availability]}`
    : '';

  const jdExcerpt = focusJD(jobDescription, 2500);
  // The candidate's own CV text (never the keyword addendum), so the letter only claims real skills.
  const cvExcerpt = (cvText || '').substring(0, 3500);

  const prompt = `Write a short, targeted cover letter that reads like it was written specifically for this job — not templated.

CANDIDATE: ${fullName} — ${yearsText} experience${levelNote}${availNote}
ROLE: ${jobTitle}
COMPANY: ${company || 'this company'}

JOB DESCRIPTION:
${jdExcerpt}

CANDIDATE CV:
${cvExcerpt}
${opts.transferable ? `
CAREER MOVE: this role is a different kind of job from the candidate's own. Keep the opening as set out below, with their real current or most recent role. In the evidence paragraph, pick the transferable skills the CV actually shows that this job needs (for example targets, client relationships, negotiation, organising, communication) and give real examples from the CV. Never say or imply the candidate has worked as a ${jobTitle} or done this job before.
` : ''}
─────────────────────────────────────────────
SILENT PRE-WORK (do not output):
1. What are the 2–3 most important requirements in the JD?
2. Which specific experience or achievement from the CV best proves each one?
3. What does the JD reveal about the day-to-day work (a challenge they mention, a team they describe, a tool they emphasise)?

─────────────────────────────────────────────
OUTPUT — 3 short paragraphs, no headings, no labels, no sign-off, no "Dear Hiring Manager":

PARAGRAPH 1 — OPENING (2 sentences):
Sentence 1: say plainly which role the candidate is applying for, and at which company if the advert names one, in the form "I'm applying for the [job title] role at [company]." No flattery or praise of the company.
Sentence 2: the candidate's most relevant strength for the role's #1 requirement, as a full sentence starting with "I", in the form "I have [N] years of [field] experience, most recently [what they do now]." Do not tie the candidate to any tool or skill here that the CV does not show.

PARAGRAPH 2 — EVIDENCE (2 or 3 sentences):
Take the 2 most important JD requirements THAT THE CV GIVES EVIDENCE FOR (skip any the CV does not show, even if the JD calls them essential). For each, write one plain sentence about what the candidate has actually done that covers it, the way a person would say it. If the CV gives a concrete result with a number for this kind of work, use it once here. Never write "This proves" or "This demonstrates".

PARAGRAPH 3 — CLOSE (1 sentence only):
A plain, specific line about wanting this role, ending with a clear ask for the interview.

─────────────────────────────────────────────
HARD RULES:
- 150 words maximum total. Short and specific gets read; a long letter that repeats the CV gets skipped
- Never use em dashes (—) or en dashes (–) anywhere. Use commas or full stops instead; for a range write "to". They read as AI-written.
- After the opening sentence, every sentence must be specific to THIS job. Cut anything that could appear in any other cover letter
- BANNED openers: "I am writing to", "I am interested in", "As a", "I am excited to", "I am passionate"
- Every sentence is a complete sentence with a subject, written in the first person. Never start a sentence with a bare phrase like "[N] years of [field] experience..." or "Leading the [team] at..."; write "I have [N] years of [field] experience..." instead
- BANNED words: "passionate", "team player", "results-driven", "hard-working", "go-getter", "leveraging", "spearheading", "seamlessly", "proactive", "dynamic", "fast learner", "hit the ground running", "self-motivated"
- Only name tools, systems, software, qualifications, certificates and licences that the CV itself names. If the JD asks for one the CV does not name, leave it out completely: do not claim it, imply it, or say the candidate is "familiar with" or "comfortable with" it
- Do NOT invent experience not in the CV. Only give years of experience as the candidate's total; never claim a number of years with one tool, system or industry unless the CV states it
- Use each achievement or number once only; never repeat the same one
- Every number must describe exactly what the CV says it measures, for the same work: "92% satisfaction" stays a satisfaction score, never a resolution rate, a target or a different task. Keep the number as the CV writes it: "60+" may become "over 60", never a range such as "60 to 70"
- Write like a confident person, not a sales script. No praise of the company or its mission. BANNED phrases: "aligns perfectly", "directly aligns", "perfect fit", "precise fit", "is matched by", "is met by", "This proves", "This demonstrates", "your directive", "I am drawn to", "addresses the core"
- Plain everyday English. Every sentence starts with a capital letter
- Do NOT mention salary
- Return ONLY the 3 paragraph body — nothing else`;

  try {
    // 150 words at most is about 210 tokens; 900 leaves room without reserving 4096.
    let letter = fixSentenceCaps(sanitizeDashes(String(await llmChat(prompt, undefined, { maxTokens: 900 }) || '').trim()));
    const bad = claimsMissing(letter, missing);
    if (letter && bad.length) {
      console.log(`  [CoverLetter] Mentions ${bad.join(', ')} (not on the CV), rewriting`);
      const again = fixSentenceCaps(sanitizeDashes(String(await llmChat(prompt + `\n- The candidate's CV does NOT show: ${bad.join(', ')}. Do not mention any of these at all.`, undefined, { maxTokens: 900 }) || '').trim()));
      if (again && claimsMissing(again, missing).length < bad.length) letter = again;
    }
    return letter || null;
  } catch {
    return null;
  }
}

// NHS "Supporting information" statement for a Trac application. NHS shortlisting scores
// candidates line by line against the PERSON SPECIFICATION (essential, then desirable
// criteria), so this is written to evidence those criteria, not as a sales-style letter.
async function generateSupportingStatement(jobTitle, employer, jobDescription, cvText) {
  if (!await llmAvailable()) return null;
  // Person-spec driven statement (vacancy map -> evidence map -> draft -> audit). Falls back
  // to the simple one-shot format below if the advert can't be mapped.
  try {
    const s = await require('./nhs_statement').generateNhsStatement(jobTitle, employer, jobDescription, cvText);
    if (s) return s;
  } catch (e) { console.log('  [Statement] structured draft failed: ' + e.message); }

  const { firstName, lastName } = cfg.APPLICANT;
  const fullName = [firstName, lastName].filter(Boolean).join(' ') || 'The applicant';
  // The person specification usually sits near the END of an NHS advert, so give the
  // model more of the advert than a normal cover letter gets.
  const jd = String(jobDescription || '');
  const specAt = jd.search(/person specification|essential criteria|essential\s*[:\n]/i);
  const jdExcerpt = specAt > 1500 ? (jd.slice(0, 1500) + '\n...\n' + jd.slice(specAt, specAt + 4500)) : jd.slice(0, 6000);
  const cvExcerpt = String(cvText || '').slice(0, 4000);

  const prompt = `Write the "Supporting information" section of an NHS job application on Trac.

CANDIDATE: ${fullName}
ROLE: ${jobTitle}
EMPLOYER: ${employer || 'the Trust'}

JOB ADVERT (includes the person specification):
${jdExcerpt}

CANDIDATE CV:
${cvExcerpt}

─────────────────────────────────────────────
HOW NHS SHORTLISTING WORKS: the panel ticks each person specification criterion (essential first, then desirable) against what the candidate wrote. Anything not clearly evidenced scores zero.

SILENT PRE-WORK (do not output): list the essential and desirable criteria from the person specification. For each, find the specific CV experience that proves it. Skip criteria the CV cannot support rather than inventing anything.

OUTPUT:
- Open with 2 sentences: why this role at this employer, and the candidate's most relevant strength.
- Then work through the criteria IN THE ORDER the person specification lists them, essential first. Give each one a short paragraph that names the requirement in plain words and proves it with a concrete example from the CV (what the candidate did, the scale, the result).
- Include one sentence linking the candidate's way of working to the NHS values (working together for patients, respect and dignity, commitment to quality of care, compassion, improving lives, everyone counts), grounded in something real from the CV.
- Close with 1 sentence on availability and enthusiasm for the role.

HARD RULES:
- 350 to 550 words, plain paragraphs, no headings, no bullet points, no sign-off
- Never use em dashes (—) or en dashes (–); use commas or full stops, and "to" for ranges
- Do NOT invent qualifications, registrations or experience that are not in the CV
- BANNED words: "passionate", "team player", "results-driven", "hard-working", "leveraging", "spearheading", "seamlessly", "dynamic", "self-motivated"
- Write in the first person, British English
- Return ONLY the statement text`;

  try {
    const text = await llmChat(prompt);
    const clean = sanitizeDashes((text || '').trim());
    return clean || null;
  } catch {
    return null;
  }
}

// Safety net for the prompt's no-dash rule: strip any em/en dashes the model
// still emits. A dash between digits becomes "to" (a range); anywhere else it
// becomes a comma, then we tidy the spacing/doubles it leaves behind.
function sanitizeDashes(text) {
  return String(text)
    .replace(/(\d)\s*[—–]\s*(\d)/g, '$1 to $2')  // "2019 – 2022" -> "2019 to 2022"
    .replace(/\s*[—–]\s*/g, ', ')                // clause dash -> comma
    .replace(/\s+([,.;:])/g, '$1')               // no space before punctuation
    .replace(/,\s*,/g, ',')                       // collapse double commas
    .replace(/,\s*\./g, '.')                      // ", ." -> "."
    .trim();
}

module.exports = { generateCoverLetter, generateSupportingStatement };
