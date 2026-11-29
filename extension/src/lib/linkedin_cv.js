// "No CV? Build one from my LinkedIn" (setup and the CVs page).
// Reads the user's OWN LinkedIn profile in a hidden tab of their Chrome (they are already signed in
// to LinkedIn there), then the licensed AI turns that text into a plain CV. Only what is on the
// profile goes in: nothing is invented, and nothing is posted to or changed on LinkedIn.
import { Page } from '../driver/page.js';
import { openMinimised } from '../agents/base.js';
import { toBase64 } from './cvtext.js';

const { llmChat } = require('../shims/llm.js');
const { writePDF } = require('../../../bot/modules/cv_pdf_writer');
const vfs = require('../shims/fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class LinkedInSignInNeeded extends Error {}

// The visible text of the page's main column, after scrolling so lazy sections load.
async function mainText(page) {
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => { window.scrollBy(0, Math.max(600, window.innerHeight)); return true; }).catch(() => {});
    await sleep(600);
  }
  return page.evaluate(() => {
    const m = document.querySelector('main') || document.body;
    return (m ? m.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 15000);
  }).catch(() => '');
}

const signInPage = (u) => /linkedin\.com\/(login|authwall|checkpoint|signup|uas\/login)|\/m\/login/i.test(u || '');

// Returns the profile's text, section by section.
async function readProfile(log) {
  const winId = await openMinimised();
  if (!winId) throw new Error('Could not open a Chrome window.');
  let page;
  try {
    log('Opening your LinkedIn profile…');
    page = await Page.open('https://www.linkedin.com/in/me/', { windowId: winId });
    await sleep(2500);
    const url = (await chrome.tabs.get(page.tabId)).url || '';
    if (signInPage(url) || !/linkedin\.com\/in\//i.test(url)) throw new LinkedInSignInNeeded('Sign in to LinkedIn in Chrome first.');
    const base = url.split('?')[0].replace(/\/+$/, '');
    const out = { profile: await mainText(page) };
    for (const [k, path] of [['experience', 'experience'], ['education', 'education'], ['skills', 'skills'], ['certifications', 'certifications']]) {
      log(`Reading your ${k}…`);
      await page.goto(`${base}/details/${path}/`).catch(() => {});
      await sleep(2000);
      out[k] = await mainText(page);
    }
    return out;
  } finally {
    await chrome.windows.remove(winId).catch(() => {});
  }
}

const PROMPT = (p, contact) => `Turn this person's LinkedIn profile into a plain-text CV.

STRICT RULES
- Use ONLY facts that appear in the profile text below. Never invent jobs, dates, employers, numbers, skills, duties or qualifications.
- If a job has a description on LinkedIn, turn it into short bullet points that keep the person's own words. If a job has no description, list the job with no bullet points. Do not write duties for it.
- Leave out LinkedIn page furniture: buttons, "Show all", follower counts, "Endorsed by", recommendations, people also viewed, ads, activity posts.
- No buzzwords (spearheaded, leveraged, results-driven, passionate). Plain British English. Use a plain hyphen (-) in date ranges, never a long dash.
- Most recent job first.

OUTPUT FORMAT (plain text, nothing before or after):
<Full name>
${contact}
PROFILE
<2 or 3 sentences built only from their headline and About section. If both are missing, leave this section out.>

WORK EXPERIENCE
<Job title> | <Company> | <Start month year> - <End month year or Present>
• <bullet>
(one line per job exactly like that, then its bullets, then a blank line before the next job)

EDUCATION
<Qualification>, <Institution> | <Years if given>

SKILLS
<comma-separated skills from the profile>

CERTIFICATIONS
<one per line, only if the profile has any>

PROFILE TEXT
=== MAIN PROFILE ===
${p.profile}
=== EXPERIENCE ===
${p.experience}
=== EDUCATION ===
${p.education}
=== SKILLS ===
${p.skills}
=== CERTIFICATIONS ===
${p.certifications}`;

// Builds the CV. Returns { text, name, type, dataB64 } ready to save like an uploaded CV.
export async function cvFromLinkedIn({ email = '', phone = '', location = '' } = {}, log = () => {}) {
  const p = await readProfile(log);
  if (String(p.profile || '').replace(/\s/g, '').length < 80) throw new Error("Couldn't read your LinkedIn profile. Open it once in Chrome, then try again.");
  log('Writing your CV from your profile…');
  const contact = [location, phone, email].map((s) => String(s || '').trim()).filter(Boolean).join(' | ') || '<leave this line out>';
  let text = String(await llmChat(PROMPT(p, contact), 120000) || '').trim();
  text = text.replace(/^```[a-z]*\n?|```$/g, '').replace(/<leave this line out>\n?/g, '').replace(/[–—]/g, '-').trim();
  if (!/WORK EXPERIENCE/i.test(text) || text.replace(/\s/g, '').length < 200) {
    throw new Error('Your LinkedIn profile has no work experience to build a CV from. Add your jobs on LinkedIn, or upload a CV instead.');
  }
  const path = '/jobai/linkedin_cv.pdf';
  await writePDF(text, path);
  return { text, name: 'CV from LinkedIn.pdf', type: 'application/pdf', dataB64: toBase64(vfs.readFileSync(path)) };
}
