// Career changers: a second look at entry-level jobs the keyword check turned down.
//
// The keyword check counts the advert's skills in the CV. That works for people applying in
// their own field, but someone moving from cabin crew into HR can never "have" HR words yet,
// so every entry-level HR job was skipped (Dec 2026: a paying user, 0 of ~100 jobs). Entry-level
// employers shortlist on transferable skills, so for those jobs only, when the keyword check
// fails, one AI call asks a recruiter's question: could this person realistically be
// shortlisted? It lists disqualifiers first (licence, required qualification, required years),
// because a small model otherwise says yes to everything.
const { llmChat } = require('../../src/services/llm');
const { focusJD } = require('./jd_focus');

const ENTRY_TITLE_RE = /\b(assistant|administrator|admin|coordinator|co-ordinator|trainee|graduate|grad|junior|jr|apprentice|apprenticeship|intern|internship|entry[- ]level|receptionist|clerk|support worker|customer service (advisor|adviser|representative|agent)|team member|crew member|associate)\b/i;
const NOT_ENTRY_TITLE_RE = /\b(senior|sr|lead|principal|manager|head of|director|vp|vice president|chief|executive assistant|personal assistant to (the )?(ceo|chair)|partner|specialist|consultant|engineer|developer|analyst)\b/i;
const ENTRY_TEXT_RE = /\b(no (previous |prior )?experience (is )?(required|necessary|needed)|full training (is )?(provided|given)|training will be provided|willing to train|we will train you|career starters?|graduate scheme|graduate programme|graduate program|entry[- ]level|first step in your career|start your career)\b/i;
const TRAINEE_RE = /\b(trainee|graduate|grad|junior|apprentice|entry[- ]level|intern)\b/i;

// An entry-level job: an entry title word (and not a senior or specialist one), or an advert
// that says no experience is needed or training is given. "Trainee Recruitment Consultant"
// counts (trainee wins over consultant).
function isEntryJob(title, description) {
  const t = String(title || '');
  if (/\b(senior|sr|lead|principal|head of|director|vp|vice president|chief)\b/i.test(t)) return false;
  if (TRAINEE_RE.test(t)) return true;
  if (ENTRY_TITLE_RE.test(t) && !NOT_ENTRY_TITLE_RE.test(t)) return true;
  return ENTRY_TEXT_RE.test(String(description || '').slice(0, 6000));
}

function prompt(cvText, jobTitle, jd) {
  return `You are a strict UK/US recruiter screening a career changer for an entry-level job. Decide if this person could realistically be shortlisted, based on transferable skills, education and any related experience. Answer honestly: most career changers are NOT a fit for most jobs.

STEP 1. Disqualifiers. List every requirement the advert states as essential, required or "must" that the CV does not show:
- a licence, registration or clearance (nursing registration, SIA, HGV or a driving licence, solicitor, CPA, security clearance)
- a specific qualification or degree subject (e.g. "CIPD Level 5 required", "Computer Science degree essential")
- a number of years of experience in this exact kind of role (e.g. "minimum 2 years HR experience", "must have worked in agency recruitment")
- specific tools or technical skills the advert says are essential (e.g. "commercial AWS and Kubernetes experience")
Things listed as "desirable", "a plus" or "nice to have" are NOT disqualifiers.

STEP 2. Transferable evidence. List real things in the CV that would help in this job: customer service, admin and record keeping, compliance, training or mentoring people, handling complaints, organising rotas, cash handling, IT skills, a relevant degree. Only what the CV actually says.

STEP 3. "eligible" is true ONLY if there are no disqualifiers AND at least 2 pieces of transferable evidence that matter for THIS job. Otherwise false.

Examples:
CV: 4 years cabin crew, mentoring new starters, compliance, BA Business. Job: HR Administrator, asks for strong admin, MS Office, a great communicator, CIPD desirable.
{"disqualifiers":[],"evidence":["record keeping and compliance","mentoring new starters","BA Business"],"eligible":true}
CV: 4 years cabin crew. Job: HR Advisor, CIPD Level 5 essential, 2+ years employee relations casework.
{"disqualifiers":["CIPD Level 5 essential","2+ years employee relations casework"],"evidence":["customer service"],"eligible":false}
CV: 3 years retail assistant. Job: Junior IT Support Technician, passion for tech, customer service, training provided.
{"disqualifiers":[],"evidence":["3 years customer service","handling customer problems"],"eligible":true}
CV: 3 years retail assistant. Job: Junior DevOps Engineer, commercial AWS, Terraform and Kubernetes experience required.
{"disqualifiers":["commercial AWS, Terraform and Kubernetes experience"],"evidence":[],"eligible":false}
CV: 2 years warehouse operative. Job: Trainee Dental Nurse, must be GDC registered or enrolled on a course.
{"disqualifiers":["GDC registration or enrolled course"],"evidence":["working to procedures"],"eligible":false}

Reply with ONLY this JSON: {"disqualifiers":[...],"evidence":[...],"eligible":true or false}

JOB TITLE: ${jobTitle}

JOB ADVERT:
${focusJD(String(jd || ''), 2500)}

CV:
${String(cvText || '').slice(0, 3500)}`;
}

// { eligible, disqualifiers, evidence }. Any AI problem counts as not eligible: the job stays
// skipped, exactly as before this check existed.
async function transferableCheck(cvText, jobTitle, jd) {
  try {
    const out = await llmChat(prompt(cvText, jobTitle, jd), 60000, { maxTokens: 400 });
    const m = String(out || '').match(/\{[\s\S]*\}/);
    if (!m) return { eligible: false, disqualifiers: [], evidence: [], error: 'no answer' };
    const j = JSON.parse(m[0]);
    const list = (x) => (Array.isArray(x) ? x : []).map((s) => String(s || '').trim()).filter(Boolean).slice(0, 8);
    const disqualifiers = list(j.disqualifiers || j.disqualifiers_found);
    const evidence = list(j.evidence || j.transferable_evidence);
    // The rule is checked here too: a "yes" with a disqualifier or thin evidence is a no.
    const eligible = j.eligible === true && !disqualifiers.length && evidence.length >= 2;
    return { eligible, disqualifiers, evidence };
  } catch (e) {
    return { eligible: false, disqualifiers: [], evidence: [], error: e.message };
  }
}

module.exports = { isEntryJob, transferableCheck };
