/**
 * relevance_gate.js
 * ─────────────────────────────────────────────────────────────────────────
 * A cheap, domain-AGNOSTIC guard that runs BEFORE the expensive CV tailoring.
 *
 * The keyword scorer can rate an off-target role highly because soft-skill
 * words (communication, customer service, documentation, stakeholder) overlap
 * between unrelated professions — e.g. an "Occupational Therapist" JD scored 85%
 * against an IT-support CV and got applied to. This gate asks the licensed LLM
 * whether the job is in the SAME occupation as the candidate's OWN target roles
 * (their configured search terms), so it works for any user's field — IT, nursing,
 * teaching, whatever they actually search for. It NEVER hardcodes a domain.
 *
 * Fail-OPEN: if the LLM is unavailable, errors, or is ambiguous, the job passes.
 * A relevance gate must never silently block every application on an outage.
 */

const { llmAvailable, llmChat } = require('../../src/services/llm');

// Returns { relevant: boolean, reason: string }. relevant:true means "apply".
async function isRelevantRole({ jobTitle, jdText, targetRoles }) {
  const roles = (targetRoles || []).filter(Boolean);
  // Can't judge a domain with no target roles → don't block.
  if (!roles.length) return { relevant: true, reason: 'no target roles configured' };
  if (!jobTitle || !jobTitle.trim()) return { relevant: true, reason: 'no job title' };

  // The title already names one of the user's own target roles ("Lead AI Engineer" for
  // "AI Engineer"): that's the job they asked for, no need to ask the LLM.
  const norm = (t) => ` ${String(t).toLowerCase().replace(/[^a-z0-9+#]+/g, ' ').trim()} `;
  const title = norm(jobTitle);
  const hit = roles.find((r) => norm(r).trim() && title.includes(norm(r)));
  if (hit) return { relevant: true, reason: `matches "${hit}"` };

  let available = false;
  try { available = await llmAvailable(); } catch (_) { available = false; }
  if (!available) return { relevant: true, reason: 'LLM unavailable — fail open' };

  const jd = String(jdText || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
  const prompt = `A job seeker is applying for the target job titles below. They may be open to SEVERAL different fields (for example both IT support and AI roles), so treat each title on its own.
${roles.slice(0, 25).map(r => `- ${r}`).join('\n')}

Here is a job they were shown:
TITLE: ${jobTitle}
DESCRIPTION: ${jd}

Question: Is this job in the same occupation / professional field as AT LEAST ONE of the target job titles above?
It does not need to match all of them. Judge the actual profession, NOT shared generic skills (communication, customer service, teamwork, documentation exist in every field and do NOT make two jobs the same occupation).
The same word can name different professions: a security officer who patrols a site is NOT a cyber security analyst, a care worker is NOT customer care, a sales assistant in a shop is NOT a sales executive. Judge what the person would actually do day to day, and the level (an entry-level shift job is not the same occupation as a professional or senior role).

Answer with EXACTLY one line, no other text:
RELEVANT: YES
or
RELEVANT: NO - <max 8 word reason>`;

  try {
    const out = String(await llmChat(prompt, undefined, { maxTokens: 60 }) || '');
    const m = out.match(/RELEVANT:\s*(YES|NO)\b[^\n]*/i);
    if (!m) return { relevant: true, reason: 'unparseable LLM reply — fail open' };
    if (/^NO/i.test(m[1])) {
      const reason = (m[0].replace(/RELEVANT:\s*NO\s*[-–—:]?\s*/i, '').trim() || 'different occupation').slice(0, 80);
      return { relevant: false, reason };
    }
    return { relevant: true, reason: 'same field' };
  } catch (err) {
    return { relevant: true, reason: `LLM error (${err.message}) — fail open` };
  }
}

module.exports = { isRelevantRole };
