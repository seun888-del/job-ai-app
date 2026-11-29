// "No CV? Build one from my LinkedIn" (setup and the CVs page).
// Reads the user's OWN LinkedIn profile in a hidden tab of their Chrome (they are already signed in
// to LinkedIn there), then the licensed AI turns that text into a plain CV. Only what is on the
// profile goes in: nothing is invented, and nothing is posted to or changed on LinkedIn.
import { Page } from '../driver/page.js';
import { openMinimised } from '../agents/base.js';
import { toBase64 } from './cvtext.js';

const { llmChat } = require('../shims/llm.js');
const { writePDF, writeStructuredPDF } = require('../../../bot/modules/cv_pdf_writer');
const { parseCV } = require('../../../bot/modules/cv_parser');
const vfs = require('../shims/fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class LinkedInSignInNeeded extends Error {}

// The visible text of the page's main column, after scrolling so lazy sections load.
async function mainText(page) {
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => { window.scrollBy(0, Math.max(600, window.innerHeight)); return true; }).catch(() => {});
    await sleep(600);
  }
  // A /details/ page: the list is the first section; after it comes LinkedIn's own clutter
  // ("Who your viewers also viewed", footer, language list).
  return page.evaluate(() => {
    const m = document.querySelector('main section') || document.querySelector('main') || document.body;
    return (m ? m.innerText : '').replace(/\n{3,}/g, '\n\n').slice(0, 15000);
  }).catch(() => '');
}

// The main profile page is mostly noise for a CV (posts, analytics, "people you may know").
// Keep only the top card (name, headline, location) and the About section; experience,
// education, skills and certificates come from their own cleaner /details/ pages.
async function profileText(page) {
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => { window.scrollBy(0, Math.max(600, window.innerHeight)); return true; }).catch(() => {});
    await sleep(500);
  }
  return page.evaluate(() => {
    const name = document.title.split('|')[0].replace(/^\(\d+\)\s*/, '').trim();
    const secs = [...document.querySelectorAll('main section')];
    const head = (s) => ((s.querySelector('h1,h2') || {}).innerText || '').trim();
    const top = secs.filter((s) => name && head(s).startsWith(name)).sort((a, b) => a.innerText.length - b.innerText.length)[0];
    const topLines = [];
    for (const l of (top ? top.innerText : name).split('\n').map((x) => x.trim()).filter(Boolean)) {
      if (l === '·' || /contact info|connections|followers|^open to$/i.test(l)) break;
      topLines.push(l);
    }
    const about = secs.find((s) => /^About\b/.test(head(s)));
    const aboutText = about ? about.innerText.replace(/^About\s*/, '').replace(/…\s*more\s*$/i, '').trim() : '';
    return `${topLines.slice(0, 4).join('\n')}\n\nABOUT\n${aboutText}`.slice(0, 6000);
  }).catch(() => '');
}

const signInPage =(u) => /linkedin\.com\/(login|authwall|checkpoint|signup|uas\/login)|\/m\/login/i.test(u || '');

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
    const out = { profile: await profileText(page) };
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
<Their LinkedIn headline, e.g. their current job title. Leave the line out if there is none.>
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
<comma-separated: the tools, systems and technical skills named in their work experience first, then the skills listed on the profile. No duplicates.>

CERTIFICATIONS
<one per line: any on the certifications page or named in their About section. Leave the section out if there are none.>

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

// The PDF from the CV text, in the clean layout of tailored CVs (plain layout as a fallback).
async function renderPdf(text) {
  const path = '/jobai/linkedin_cv.pdf';
  const name = text.split('\n')[0].trim();
  try {
    const cv = parseCV(text, { overrideName: name });
    if (!cv.experience || !cv.experience.length) throw new Error('no jobs');
    await writeStructuredPDF(cv, path, { overrideName: name });
  } catch (_) { await writePDF(text, path); }
  return toBase64(vfs.readFileSync(path));
}

// A CV made from LinkedIn has no phone number (LinkedIn rarely shows one), and setup asks for
// the phone after the CV is made. When the user saves their details, put the current phone,
// town and email in the CV's contact line and redraw the PDF. Uploaded CVs are never touched.
export async function withContact(cv, { phone = '', email = '', location = '' } = {}) {
  if (!cv || !cv.fromLinkedIn || !cv.text) return cv;
  const contact = [location, phone, email].map((s) => String(s || '').trim()).filter(Boolean).join(' | ');
  if (!contact) return cv;
  const lines = cv.text.split('\n');
  // Name is line 0, then maybe a headline, then the contact line (has @, a number or a |).
  let i = lines.slice(1, 4).findIndex((l) => /@|\d{5,}|\|/.test(l));
  if (i >= 0) { i += 1; if (lines[i].trim() === contact) return cv; lines[i] = contact; }
  else {
    const at = lines[1] && !/^[A-Z][A-Z &]+$/.test(lines[1].trim()) ? 2 : 1; // after the headline, if there is one
    lines.splice(at, 0, contact);
  }
  const text = lines.join('\n');
  return { ...cv, text, dataB64: await renderPdf(text) };
}

// Builds the CV. Returns { text, name, type, dataB64 } ready to save like an uploaded CV.
export async function cvFromLinkedIn({ email = '', phone = '', location = '' } = {}, log = () => {}) {
  const p = await readProfile(log);
  if (String(p.profile || '').replace(/\s/g, '').length < 10 || String(p.experience || '').replace(/\s/g, '').length < 40) throw new Error("Couldn't read your LinkedIn profile. Open it once in Chrome, then try again.");
  log('Writing your CV from your profile…');
  const contact = [location, phone, email].map((s) => String(s || '').trim()).filter(Boolean).join(' | ') || '<leave this line out>';
  let text = String(await llmChat(PROMPT(p, contact), 120000) || '').trim();
  text = text.replace(/^```[a-z]*\n?|```$/g, '').replace(/<leave this line out>\n?/g, '').replace(/[–—]/g, '-').trim();
  // A template line the AI copied instead of filling in ("<Their LinkedIn headline...>").
  text = text.split('\n').filter((l) => !/^<[^>]*>$/.test(l.trim())).join('\n');
  if (!/WORK EXPERIENCE/i.test(text) || text.replace(/\s/g, '').length < 200) {
    throw new Error('Your LinkedIn profile has no work experience to build a CV from. Add your jobs on LinkedIn, or upload a CV instead.');
  }
  // Same clean layout as tailored CVs (bold titles, company, dates), with nothing trimmed:
  // this is the user's base CV.
  return { text, name: 'CV from LinkedIn.pdf', type: 'application/pdf', dataB64: await renderPdf(text) };
}
