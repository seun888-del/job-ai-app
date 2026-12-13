// Recruiter agent (UK): finds jobs on the UK government's job site (jobs.service.gov.uk, Work Hub,
// which replaced Find a Job). For each one that takes applications by email (the recruiter's
// application inbox), it sends the tailored CV and cover letter from the user's own Gmail.
// No account, no tab. Same rules as the app's bot/bot_workhub.js.
import cfg from '../shims/config.js';
import * as store from '../lib/store.js';
import { SiteAgent } from './base.js';
import { sendGmail, gmailStatus } from '../lib/gmail.js';

const wh = require('../../../bot/modules/workhub');
const recipes = require('../../../bot/modules/ats_recipes');
const titleMatch = require('../../../bot/modules/title_match');
const { applyEmail } = require('../../../bot/modules/apply_email');
const fs = require('fs');
const SOURCE = 'workhub';
export const WORKHUB_ORIGINS = ['https://www.jobs.service.gov.uk/*'];
// Recruitment agencies' application page (JobAdder), sent by Employer websites.
export const APTRACK_ORIGINS = ['https://www.aptrack.co/*'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const WEBSITE_SKIP = "Applies on the employer's own website, not by email";
// A recruiter's email address written in the advert ("or email your CV to jo@agency.co.uk"):
// only one the advert asks you to send a CV or application to, never no-reply, privacy or gov.uk.
const BAD_INBOX = /^(no-?reply|do-?not-?reply|donotreply|privacy|gdpr|dpo|data\.?protection|unsubscribe|complaints?|safeguarding|accounts?|invoices?|info@jobs)/i;
export function advertEmail(text) {
  const t = String(text || '');
  for (const m of t.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g)) {
    const email = m[0].replace(/\.+$/, '').toLowerCase();
    if (BAD_INBOX.test(email) || /\.(png|jpe?g|gif|svg|webp)$/.test(email) || /(^|\.)service\.gov\.uk$|@jobs\.service/.test(email.split('@')[1] || '')) continue;
    const near = t.slice(Math.max(0, m.index - 200), m.index + email.length + 60);
    if (!/\b(cv|c\.v\.|resume|apply|application|applications|send|email)\b/i.test(near)) continue;
    const ref = [...t.matchAll(/\b(?:job\s*)?ref(?:erence)?(?:\s*(?:no\.?|number|code))?\s*[:#-]?\s*([A-Z0-9][A-Z0-9\/_-]{2,20})\b/gi)].map((r) => r[1]).find((r) => /\d/.test(r)) || '';
    return { email, ref };
  }
  return null;
}
// Jobs found here that apply on a hiring site Employer websites can fill (Greenhouse, Workable...)
// are passed to it (store key 'atsHandoff'), instead of being skipped for having no email.
export async function handToEmployerSites(job, url, description = '') {
  let u; try { u = new URL(url); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  const ats = recipes.detect(url);
  if (ats === 'generic' || !recipes.has('supported', ats) || recipes.offReason(ats)) return false;
  if (ats === 'aptrack' && !(await chrome.permissions.contains({ origins: APTRACK_ORIGINS }).catch(() => false))) return false;
  const list = (await store.get('atsHandoff').catch(() => null)) || [];
  if (list.some((x) => x.url === url)) return true;
  list.push({ jobId: 'whx_' + String(job.workHubId || job.jobId), title: job.title, company: job.company, url, location: job.location || '', description: String(description || '').slice(0, 8000), ats, at: Date.now() });
  await store.set('atsHandoff', list.slice(-200));
  return true;
}

export async function workHubReady() {
  const perm = await chrome.permissions.contains({ origins: WORKHUB_ORIGINS }).catch(() => false);
  const g = await gmailStatus();
  return { perm, gmail: g.connected, email: g.email || '' };
}

export class WorkHubAgent extends SiteAgent {
  constructor({ onChange } = {}) {
    super({ source: SOURCE, label: 'Recruiter', onChange });
    this.lazyWindow = true; // plain HTTP and the Gmail API: never opens a tab
    this.minWords = 60;
  }

  async signIn() {
    const r = await workHubReady();
    if (!r.perm || !r.gmail) { this.log('Press Connect Gmail on the Recruiter Agent card so it can send applications from your email.'); return false; }
    return true;
  }

  async search() {
    const terms = (cfg.JOB_SEARCHES || []).map((t) => String(t).trim()).filter(Boolean);
    if (!terms.length) { this.log('Add job titles in Search Preferences to find jobs.'); return; }
    const matchers = titleMatch.compile(terms);
    const loc = String(cfg.LOCATION || '').trim();
    const where = !loc || /^(uk|united kingdom|england|great britain)$/i.test(loc) ? '' : loc.split(',')[0].trim();
    const all = await store.jobs();
    // The same job already found on another site (company site, Reed...) is never sent twice.
    const seen = new Set(all.map((x) => `${same(x.title)}|${same(x.company)}`));
    let queued = 0, emailable = 0, handed = 0;
    // Once: jobs skipped in the last 30 days for applying on the employer's website are checked
    // again, so the ones Employer websites can send are passed to it.
    const st = (await store.get('settings')) || {};
    if (!st.whHandoffRecheck2) {
      const since = Date.now() - 30 * 864e5;
      const n = await store.removeJobs((x) => x.source === SOURCE && x.status === 'skipped' && x.reason === WEBSITE_SKIP && Date.parse(x.updatedAt || x.createdAt || 0) >= since);
      await store.patch('settings', { whHandoffRecheck2: new Date().toISOString() });
      if (n) { this.log(`Checking ${n} job(s) again that apply on the employer's website.`); for (let i = all.length - 1; i >= 0; i--) if (all[i].source === SOURCE && all[i].status === 'skipped' && all[i].reason === WEBSITE_SKIP && Date.parse(all[i].updatedAt || all[i].createdAt || 0) >= since) all.splice(i, 1); }
    }
    const seenNow = new Set(all.map((x) => `${same(x.title)}|${same(x.company)}`));
    seen.clear(); for (const k of seenNow) seen.add(k);
    for (const term of terms) {
      if (!this.running) return;
      let jobs = [];
      try { jobs = await wh.search(term, { location: where }); } catch (e) { this.log(`Search failed for "${term}": ${e.message}`); continue; }
      const fits = jobs.filter((j) => titleMatch.titleMatches(j.title, matchers));
      this.log(`"${term}"${where ? ` near ${where}` : ''}: ${jobs.length} job(s) on the UK government job site, ${fits.length} match your title.`);
      for (const j of fits) {
        if (!this.running) return;
        if (all.some((x) => x.jobId === j.jobId) || seen.has(`${same(j.title)}|${same(j.company)}`)) continue;
        seen.add(`${same(j.title)}|${same(j.company)}`);
        const job = { jobId: j.jobId, title: j.title, company: j.company, url: j.url, location: j.location, pay: j.salary, workHubId: j.id };
        // Only jobs that take email can be sent: check before spending AI on the CV.
        const how = await wh.howToApply(j.id).catch(() => ({ ok: false }));
        await sleep(500);
        if (!how.ok) continue; // the site didn't answer: try again next round
        const noEmail = wh.noEmailReason(how);
        if (noEmail && how.website) {
          const p = await wh.fetchPosting(j.id).catch(() => ({ ok: false }));
          await sleep(500);
          if (p.ok && p.expired) { await store.addJob({ ...job, source: SOURCE, status: 'skipped', reason: 'Job has closed' }); continue; }
          // An employer site Job-AI can fill: Employer websites sends it instead.
          if (await handToEmployerSites(job, how.website, p.ok ? p.description : '')) {
            await store.addJob({ ...job, source: SOURCE, status: 'skipped', reason: 'Passed to Employer websites', trackerHidden: true });
            handed++; continue;
          }
          // The advert itself asks for CVs by email: send it that way.
          const ad = p.ok ? advertEmail(p.description) : null;
          if (ad) {
            emailable++;
            const before = (await store.byStatus('pending', SOURCE)).length;
            await this.queueIfWanted({ ...job, advertEmail: ad.email, advertRef: ad.ref }, { description: `${j.salary ? `Pay: ${j.salary}. ` : ''}${p.description}` });
            if ((await store.byStatus('pending', SOURCE)).length > before) queued++;
            continue;
          }
        }
        if (noEmail) { await store.addJob({ ...job, source: SOURCE, status: 'skipped', reason: noEmail }); continue; }
        emailable++;
        const p = await wh.fetchPosting(j.id);
        await sleep(500);
        if (!p.ok) { this.log(`Could not read the advert for ${j.title}, trying again next round.`); continue; }
        if (p.expired) { await store.addJob({ ...job, source: SOURCE, status: 'skipped', reason: 'Job has closed' }); this.log(`Skipped: ${j.title} @ ${j.company} (job has closed)`); continue; }
        const before = (await store.byStatus('pending', SOURCE)).length;
        await this.queueIfWanted(job, { description: `${j.salary ? `Pay: ${j.salary}. ` : ''}${p.description}` });
        if ((await store.byStatus('pending', SOURCE)).length > before) queued++;
      }
    }
    this.log(`Search done: ${emailable} new job(s) take applications by email, ${queued} sent for CV matching.${handed ? ` ${handed} more apply on employer sites Job-AI can fill: passed to Employer websites.` : ''}`);
  }

  // Addresses already emailed in the last 30 days: one application per inbox.
  async recentlyEmailed() {
    const since = Date.now() - 30 * 864e5;
    return new Set((await store.jobs()).filter((j) => j.applyEmail && j.status === 'applied' && Date.parse(j.appliedAt || j.updatedAt || 0) >= since).map((j) => j.applyEmail));
  }

  emailText(job, from = '') {
    const A = cfg.APPLICANT;
    return applyEmail({ title: job.title, company: job.company, coverLetter: job.coverLetter, name: [A.firstName, A.lastName].filter(Boolean).join(' '),
      phone: A.phone, from, region: 'uk', board: 'the UK government job site' });
  }

  // Follow-ups (Settings: "Follow up with recruiters"): 5 working days after an emailed application,
  // one short polite note in the same email thread, unless the user has marked the job as replied
  // or moved it on in the Tracker. Never more than one per application, at most 5 a run.
  async followUps() {
    const s = (await store.get('settings')) || {};
    if (!s.recruiterFollowUp) return;
    const due = (iso) => { let d = new Date(iso), n = 0; while (n < 5) { d = new Date(d.getTime() + 864e5); if (d.getDay() % 6) n++; } return d.getTime() <= Date.now(); };
    const A = cfg.APPLICANT; const name = [A.firstName, A.lastName].filter(Boolean).join(' ');
    const jobs = (await store.jobs()).filter((j) => j.source === SOURCE && j.status === 'applied' && j.applyEmail && j.mail && !j.followedUpAt
      && (!j.stage || j.stage === 'applied') && j.appliedAt && due(j.appliedAt) && Date.now() - Date.parse(j.appliedAt) < 30 * 864e5);
    for (const job of jobs.slice(0, 5)) {
      if (!this.running) return;
      const text = `Hello,\n\nI wanted to follow up on my application for the ${job.title} role, sent on ${new Date(job.appliedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}. I am still very interested and would be glad to talk whenever suits you.\n\nKind regards,\n${name}`;
      try {
        await sendGmail({ to: job.applyEmail, fromName: name, subject: /^re:/i.test(job.mail.subject) ? job.mail.subject : `Re: ${job.mail.subject}`, text, threadId: job.mail.threadId || undefined, inReplyTo: job.mail.messageId || '' });
        await store.updateJob(job.jobId, { followedUpAt: new Date().toISOString() });
        this.log(`Followed up: ${job.title} @ ${job.company}`);
      } catch (e) { this.log('Follow-up not sent: ' + e.message); if (/reconnect|Connect Gmail/i.test(e.message)) return; }
      await sleep(8000 + Math.random() * 7000);
    }
  }

  async applyReady() {
    await this.followUps().catch(() => {});
    const emailed = await this.recentlyEmailed();
    for (const job of await store.byStatus('cv_ready', SOURCE)) {
      if (!this.running) return;
      if ((await store.capUsed()) >= cfg.MAX_APPLICATIONS_PER_DAY) { this.log('Daily limit reached.'); return; }
      const skip = async (reason) => { await store.updateJob(job.jobId, { status: 'skipped', reason }); this.log(`Skipped: ${job.title} @ ${job.company} (${reason})`); this.onChange(); };
      const how = await wh.howToApply(job.workHubId || String(job.jobId).replace(/^workhub_/, '')).catch(() => ({ ok: false }));
      if (!how.ok) { this.log(`Could not read how to apply for ${job.title}, trying again later.`); continue; }
      // The advert's own email address, when the site's link goes to the employer's website.
      const to = how.email || (how.website && job.advertEmail) || '';
      if (!to) { await skip(wh.noEmailReason(how)); continue; }
      if (emailed.has(to)) { await skip('Already applied to this recruiter by email in the last 30 days'); continue; }
      let bytes; try { bytes = fs.readFileSync(job.cvPath); } catch (_) { bytes = null; }
      if (!bytes || !bytes.length) { await skip('No tailored CV to attach'); continue; }
      const A = cfg.APPLICANT;
      const name = [A.firstName, A.lastName].filter(Boolean).join(' ');
      const subject = [`Application for ${job.title}${job.advertRef && !how.email ? ` (ref ${job.advertRef})` : ''}`, name].filter(Boolean).join(', ');
      await store.updateJob(job.jobId, { status: 'applying' });
      this.log(`Emailing: ${job.title} @ ${job.company}`);
      try {
        const me = (await gmailStatus()).email || '';
        const messageId = `<jobai.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}@${me.split('@')[1] || 'gmail.com'}>`;
        const sent = await sendGmail({ to, fromName: name, subject, messageId, text: await this.emailText(job, me),
          attachments: [{ filename: `${name || 'My'} CV.pdf`.replace(/[\\/:*?"<>|]/g, ''), bytes, contentType: 'application/pdf' }] });
        await store.updateJob(job.jobId, { applyEmail: to, reason: how.email ? 'Emailed from your Gmail' : 'Emailed from your Gmail, to the address in the advert', mail: { subject, messageId, threadId: sent.threadId || '' } });
        emailed.add(to);
        await this.record(job, true);
      } catch (e) {
        await this.record(job, { error: e.message });
        if (/reconnect|Connect Gmail/i.test(e.message)) { this.log(e.message); return; }
      }
      await sleep(8000 + Math.random() * 7000);
    }
  }
}
