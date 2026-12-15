// Shared loop for the Reed, LinkedIn and company-site agents: each works in its own tab of one
// shared minimised Chrome window and repeats  search -> score (tailor CV) -> apply  every round, stopping at the
// daily limit. Site-specific steps come from the subclass: signIn(), search(), apply(job).
import cfg from '../shims/config.js';
import * as store from '../lib/store.js';
import { Page } from '../driver/page.js';
import { scoreJob } from './scorer.js';

const salary = require('../../../bot/modules/salary_filter');
const sponsorship = require('../../../bot/modules/sponsorship');
const jobTypes = require('../../../bot/modules/job_types');

// Another job type the user added (job_types.js), or null for the main search.
const typeOf = (job) => (job.source === 'usajobs' ? null : jobTypes.typeFor(String(job.title || '').split('\n')[0], { searchTerms: cfg.PRIMARY_SEARCHES || [], jobTypes: cfg.JOB_TYPES || [] }));
// Jobs for a job type added in the last 30 minutes are tailored first, so the user sees results.
const freshFirst = (list) => ((cfg.JOB_TYPES || []).some((jt) => jobTypes.isFresh(jt))
  ? list.filter((j) => jobTypes.isFresh(typeOf(j))).concat(list.filter((j) => !jobTypes.isFresh(typeOf(j)))) : list);
// Extra job types get at most EXTRA_DAILY of today's applications while the main search still has
// jobs waiting (the main titles are what the user came for). With nothing else waiting, no limit.
async function extraTypeFull(job) {
  const jt = (cfg.JOB_TYPES || []).find((t) => t.id === job.jobType) || typeOf(job);
  if (!job.jobType && !jt) return false;
  // A career track set to "same priority as my main jobs" has no daily share.
  if (jt && jt.share === 'equal') return false;
  const today = new Date().toDateString();
  const all = await store.jobs();
  const sentExtra = all.filter((j) => j.status === 'applied' && j.jobType && j.appliedAt && new Date(j.appliedAt).toDateString() === today).length;
  if (sentExtra < jobTypes.EXTRA_DAILY) return false;
  return all.some((j) => ['pending', 'cv_ready'].includes(j.status) && !j.jobType && !typeOf(j));
}
// Tailored jobs waiting to be sent. Extra-type ones held back by the daily share don't count, or
// they would stop the main search's jobs from being tailored.
async function backlog() {
  const n = await store.readyBacklog();
  const held = (await store.byStatus('cv_ready')).find((j) => j.jobType);
  if (!held || !(await extraTypeFull(held))) return n;
  return n - (await store.byStatus('cv_ready')).filter((j) => j.jobType).length;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROUND_MS = 20 * 60 * 1000;
const llm = require('../shims/llm.js');

// LinkedIn, Reed and NHS jobs: is the employer on the UK sponsor register? Asked once per
// company. A failed check counts as "no" (the old behaviour) and is asked again next time.
const sponsorCache = new Map();
async function isLicensedSponsor(company) {
  const c = String(company || '').trim();
  if (!c) return false;
  if (sponsorCache.has(c)) return sponsorCache.get(c);
  try {
    const r = await fetch('https://api.tryjobai.com/v1/sponsors/check?company=' + encodeURIComponent(c), { headers: llm.headers(), signal: AbortSignal.timeout(10000) });
    const ok = r.ok && (await r.json()).licensed === true;
    if (r.ok) sponsorCache.set(c, ok);
    return ok;
  } catch (_) { return false; }
}

export function detectWorkType(d) {
  d = String(d || '').toLowerCase();
  if (/\bfully remote\b|\b100%\s*remote\b|\bremote only\b|\bremote position\b|\bwork from home\b|\bwfh\b|\bremote working\b|\bremote role\b|\bremote job\b/.test(d)) return 'remote';
  if (/\bhybrid\b/.test(d)) return 'hybrid';
  return 'onsite';
}

// A minimised window. Chrome on Windows restores it (normal, often focused) the first time a
// page draws in it, so watch for that and minimise it again. The watch ends a few seconds after
// the first restore, or when Job-AI shows the window on purpose (showWindow).
const watching = new Map();
// Windows Job-AI opened this session: 'work' (the agents' tabs) or 'held' (forms waiting for the
// user). Kept in session storage so background.js can close the work window when the Job-AI page
// closes, and so the leftover-window clean-up never touches a window that's in use.
export const ownWindowIds = new Set();
async function noteOwnWindow(id, kind) {
  ownWindowIds.add(id);
  try { const { ownWindows = {} } = await chrome.storage.session.get('ownWindows'); ownWindows[id] = kind; await chrome.storage.session.set({ ownWindows }); } catch (_) {}
}
export async function openMinimised(opts = { url: 'about:blank' }, kind = '') {
  const win = await chrome.windows.create({ ...opts, focused: false, state: 'minimized' }).catch(() => null);
  if (!win) return null;
  if (kind) noteOwnWindow(win.id, kind);
  if (win.state !== 'minimized') await chrome.windows.update(win.id, { state: 'minimized' }).catch(() => {});
  let ending = false;
  const stop = () => { chrome.windows.onBoundsChanged.removeListener(fix); chrome.windows.onRemoved.removeListener(gone); watching.delete(win.id); };
  const gone = (id) => { if (id === win.id) stop(); };
  const fix = async (w) => {
    if (w.id !== win.id) return;
    const x = await chrome.windows.get(win.id).catch(() => null);
    if (!x || x.state === 'minimized' || !watching.has(win.id)) return;
    chrome.windows.update(win.id, { state: 'minimized' }).catch(() => {});
    if (!ending) { ending = true; setTimeout(stop, 3000); }
  };
  chrome.windows.onBoundsChanged.addListener(fix);
  chrome.windows.onRemoved.addListener(gone);
  watching.set(win.id, stop);
  return win.id;
}
export function showWindow(id) {
  const stop = watching.get(id); if (stop) stop();
  return chrome.windows.update(id, { state: 'normal', focused: true }).catch(() => {});
}

// All agents share one minimised window, each in its own tab. It closes when the last one stops.
let sharedWin = null;
const winUsers = new Set();
export async function agentWindow(agent) {
  winUsers.add(agent);
  const id = sharedWin && (await sharedWin);
  if (id && (await chrome.windows.get(id).catch(() => null))) return id;
  sharedWin = openMinimised(undefined, 'work').then(async (wid) => {
    // The blank tab Chrome opens with a new window: closed once the first agent has its own tab.
    const [t] = wid ? await chrome.tabs.query({ windowId: wid }).catch(() => []) : [];
    if (t) starterTabs.set(wid, t.id);
    return wid;
  });
  return sharedWin;
}
const starterTabs = new Map();
export function dropStarterTab(windowId) {
  const id = starterTabs.get(windowId);
  if (id == null) return;
  starterTabs.delete(windowId);
  chrome.tabs.remove(id).catch(() => {});
}
export async function releaseWindow(agent) {
  winUsers.delete(agent);
  const id = agent.windowId;
  if (!id) return;
  if (winUsers.size) { if (agent.page && !agent.page.isClosed()) await chrome.tabs.remove(agent.page.tabId).catch(() => {}); return; }
  sharedWin = null;
  await chrome.windows.remove(id).catch(() => {});
}

// Closing an agent's browser window stops that agent, same as closing the app's browser.
export function stopOnWindowClose(agent) {
  const onRemoved = (id) => {
    if (id !== agent.windowId) return;
    agent.windowId = null;
    // Closed by hand or by accident: this run ends, and the dashboard starts the agent again in a
    // minute with a fresh window, unless the user presses Stop applying in the meantime.
    if (agent.running) { agent.running = false; agent.windowClosed = true; agent.log('Work window closed. Starting again in a minute. To stop, press Stop applying.'); agent.onChange(); }
  };
  chrome.windows.onRemoved.addListener(onRemoved);
  return () => chrome.windows.onRemoved.removeListener(onRemoved);
}

export class SiteAgent {
  constructor({ source, label, onChange = () => {} }) { this.source = source; this.label = label; this.onChange = onChange; this.running = false; this.page = null; this.windowId = null; }
  // `running` is also true while the agent warms up (prepareFirst): its loops carry on. `started`
  // is only the user's Start, and is what the dashboard shows.
  get running() { return !!this._running || !!this.preparing; }
  set running(v) { this._running = v; }
  get started() { return !!this._running; }

  // Before the first Start: find and tailor the first job in the background, so Start sends it at
  // once. Nothing is sent here. Stop (or a Start that takes over) ends it after the current step.
  async prepareFirst() {
    if (this._running || this.preparing || !this.prepareSearch) return;
    this.preparing = true;
    this._prep = (async () => {
      try {
        // Four applications ready, so the first four go out within a minute of Start. A job can
        // still fail the CV match after it's found: up to 16 tries.
        for (let i = 0; i < 16 && this.preparing; i++) {
          if ((await store.byStatus('cv_ready', this.source)).length >= 4) break;
          await this.prepareSearch();
          if (!this.preparing || !(await store.byStatus('pending', this.source)).length) break;
          await this.scorePending({ untilOneReady: true });
        }
      } catch (e) { this.log('Getting ready: ' + e.message); }
      finally { this.preparing = false; this._prep = null; this.onChange(); }
    })();
    return this._prep;
  }
  log(m) { store.log(`[${this.label}] ${m}`); }
  async signIn() { return true; }
  async search() {}
  async apply() { return false; }

  // One run at a time. A Start that comes while the last run is still finishing its step (Stop
  // then Start, or auto-run starting it again) waits for that run to end and tidy its tab away,
  // so two runs never share one agent and each run's pages are closed when it ends.
  async start() {
    if (this._running) return;
    if (this._loop) { await this._loop.catch(() => {}); if (this._running) return; }
    const run = this._run();
    this._loop = run;
    try { await run; } finally { if (this._loop === run) this._loop = null; }
  }
  async _run() {
    if (this._running) return;
    // A warm-up already running: let it finish its CV, then send that one first.
    if (this._prep) { this.log('Finishing your first tailored CV, then sending it.'); await this._prep.catch(() => {}); }
    this.running = true; this.onChange();
    this.log('Starting.');
    try {
      if (!this.lazyWindow) await this.ensurePage();
      while (this.running) {
        const off = cfg.outsideSchedule();
        if (off) { if (this._offMsg !== off) this.log(off); this._offMsg = off; await this.wait(Date.now() + 5 * 60 * 1000); continue; }
        this._offMsg = '';
        const roundEnd = Date.now() + ROUND_MS;
        const ok = await this.signIn().catch((e) => { this.log('Sign-in check failed: ' + e.message); return false; });
        if (globalThis.__jobaiSiteAuth) globalThis.__jobaiSiteAuth(this.source, !!ok);
        // Signed out of the site: stop here (no login pages left open). The dashboard asks the user to
        // sign in, and auto-run starts this agent again once Chrome is signed in.
        if (!ok) { this.log(`Signed out of ${this.label}. Sign in on the dashboard and Job-AI carries on there.`); this.running = false; break; }
        if (globalThis.__jobaiStep) globalThis.__jobaiStep('site_connected');
        // Applications start going out within minutes of Start: a search that finds a few good
        // jobs stops early (cutShort, Company Sites), those are tailored and sent one by one,
        // then the search carries on from where it stopped.
        // A CV tailored before Start (prepareFirst) goes out first, before any searching.
        if (!this._sentWarm) { this._sentWarm = true; if ((await store.byStatus('cv_ready', this.source)).length) await this.applyReady(); }
        let more = false;
        do {
          this.cutShort = false;
          await this.search({ more }).catch((e) => this.log('Search error: ' + e.message));
          more = true;
          await this.scoreAndApply();
        } while (this.running && this.cutShort);
        this.log(`Round done. Next search at ${new Date(roundEnd).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
        await this.wait(roundEnd);
      }
    } catch (e) {
      this.log('Stopped: ' + e.message);
    } finally {
      if (this._unwatch) this._unwatch();
      this._unwatch = null;
      this.running = false;
      await releaseWindow(this);
      this.page = null; this.windowId = null;
      this.onChange();
    }
  }
  // The agents' shared minimised window, opened on first use.
  async ensurePage() {
    if (this.page && (await this.page.alive())) return this.page;
    if (!this.windowId) {
      this.windowId = await agentWindow(this);
      if (!this._unwatch) this._unwatch = stopOnWindowClose(this);
    }
    this.page = await Page.open('about:blank', { windowId: this.windowId });
    dropStarterTab(this.windowId);
    return this.page;
  }
  stop() { this.preparing = false; this.wanted = false; if (this._running) { this.running = false; this.log('Stopping after the current step.'); this.onChange(); } }
  async wait(until) { while (this.running && Date.now() < until && !this._wake) await sleep(1000); this._wake = false; }
  // Search again now instead of at the next round (a job type was just added).
  wakeUp() { if (this.running) this._wake = true; }

  // Common skip rules before a job is queued (same as the app's filterAndQueue).
  async queueIfWanted(job, details) {
    const t = (job.title || '').toLowerCase();
    // Every job left out says why in the log, so nothing disappears silently.
    const said = (reason) => this.log(`Skipped: ${job.title}${job.company ? ` @ ${job.company}` : ''} (${reason})`);
    if (cfg.TITLE_BLOCKLIST.some((k) => t.includes(k))) return said('a word in the title is on your block list');
    if (cfg.COMPANY_BLOCKLIST.some((b) => (job.company || '').toLowerCase().includes(b))) return said('company is on your block list');
    const add = async (fields) => { const ok = await store.addJob({ ...job, ...fields, source: this.source }); if (ok && fields.status === 'skipped') said(fields.reason); return ok; };
    if (details && details.hasEasyApply === false) return add({ status: 'skipped', reason: details.isExternalOnly ? 'External site' : 'No apply button' });
    if (!details || !details.description || details.description.trim().split(/\s+/).length < (this.minWords || 80)) return add({ status: 'skipped', reason: 'Job description too short or missing' });
    if (details.isTrainingCourse || cfg.isTrainingCourseJD(details.description, job.title)) return add({ status: 'skipped', reason: 'Training course' });
    // A site that states the work type (Wellfound's job cards) beats guessing from the text.
    const workType = details.workType || detectWorkType(details.description);
    if (!cfg.WORK_TYPE_PRIORITY.includes(workType)) return add({ status: 'skipped', reason: `Work type (${workType}) not wanted` });
    if (cfg.APPLICANT.seekSponsorship && !(await sponsorship.offersSponsorship(details.description).catch(() => false))) {
      // Most adverts never mention sponsorship. An employer on the UK sponsor register (the job
      // feed's licensed_sponsor) can still go through unless the advert rules it out.
      if (!details.licensedSponsor && !(await isLicensedSponsor(job.company))) return add({ status: 'skipped', reason: 'No sponsorship offered' });
      const lic = sponsorship.licensedSponsorOk(details.description);
      if (!lic.ok) return add({ status: 'skipped', reason: lic.why });
    }
    if (!salary.isAcceptable(details.description, cfg.APPLICANT.salaryExpectation)) return add({ status: 'skipped', reason: 'Below your salary expectation' });
    const ok = await add({ ...details, workType, status: 'pending' });
    if (ok) { this.log(`Found: ${job.title} @ ${job.company}`); this.onChange(); }
  }

  async scorePending({ untilOneReady = false } = {}) {
    for (const job of freshFirst(await store.byStatus('pending', this.source))) {
      if (!this.running) return;
      // Only tailor what can still be sent today (+2 spare). The rest wait until tomorrow.
      const left = Math.max(0, cfg.MAX_APPLICATIONS_PER_DAY - (await store.capUsed()));
      if ((await backlog()) >= left + 2) return;
      await scoreJob(job, (m) => this.log(m)).catch((e) => this.log('Scoring error: ' + e.message));
      this.onChange();
      if (untilOneReady && (await store.byStatus('cv_ready', this.source)).length) return;
    }
  }

  // Tailor and send one job at a time, so the first application goes out as soon as its CV is
  // ready instead of after every job in the round is tailored. While one is being sent, the
  // next job's CV is already being tailored (the job list's saves are queued, so this is safe).
  async scoreAndApply() {
    // "Review before applying": nothing is sent without the user, so just tailor the lot.
    if (((await store.get('settings')) || {}).reviewBeforeApply) { await this.scorePending(); return this.applyReady(); }
    const tried = new Set();
    const tailorNext = async () => {
      if (!this.running) return false;
      // Only tailor what can still be sent today (+2 spare). The rest wait until tomorrow.
      const left = Math.max(0, cfg.MAX_APPLICATIONS_PER_DAY - (await store.capUsed()));
      if ((await backlog()) >= left + 2) return false;
      let job = null;
      for (const j of freshFirst(await store.byStatus('pending', this.source))) {
        if (tried.has(j.jobId)) continue;
        if (await extraTypeFull(j)) { tried.add(j.jobId); continue; } // waits for tomorrow
        job = j; break;
      }
      if (!job) return false;
      tried.add(job.jobId);
      await scoreJob(job, (m) => this.log(m)).catch((e) => this.log('Scoring error: ' + e.message));
      this.onChange();
      return true;
    };
    let ahead = tailorNext();
    while (this.running) {
      const more = await ahead;
      ahead = more ? tailorNext() : null;
      await this.applyReady();
      if (!ahead) return;
    }
    if (ahead) await ahead.catch(() => {});
  }

  async applyReady() {
    const order = {}; cfg.WORK_TYPE_PRIORITY.forEach((w, i) => { order[w] = i; });
    const ready = freshFirst((await store.byStatus('cv_ready', this.source)).sort((a, b) => (order[a.workType] ?? 99) - (order[b.workType] ?? 99)));
    for (const job of ready) {
      if (!this.running) return;
      if ((await store.capUsed()) >= cfg.MAX_APPLICATIONS_PER_DAY) { this.log(cfg.MOVE.on && (await store.monthLeft()) <= 0 ? "This month's limit is reached." : 'Daily limit reached.'); return; }
      // Left ready for tomorrow (or for when the main search runs out of jobs).
      if (await extraTypeFull(job)) { if (this._extraMsg !== new Date().toDateString()) this.log(`${jobTypes.EXTRA_DAILY} applications sent for your extra jobs today. Your main jobs go first now.`); this._extraMsg = new Date().toDateString(); continue; }
      await store.updateJob(job.jobId, { status: 'applying' });
      this.log(`Applying: ${job.title} @ ${job.company}`);
      let r;
      try { r = await this.apply(job); } catch (e) { r = { error: e.message }; }
      await this.record(job, r);
      await sleep(this.pauseAfter(job));
    }
  }

  // Pause between applications, so forms on job sites aren't filled at machine speed.
  pauseAfter() { return 8000 + Math.random() * 7000; }

  async record(job, r) {
    if (r === true) { await store.updateJob(job.jobId, { status: 'applied', appliedAt: new Date().toISOString() }); this.log(`✓ Applied: ${job.title}`); }
    else if (r === null) await store.updateJob(job.jobId, { status: 'skipped', reason: 'Already applied' });
    else if (r === 'external') await store.updateJob(job.jobId, { status: 'skipped', reason: 'Applies on an external site' });
    else if (r === 'cv_not_attached') {
      // The site's CV upload often fails for a moment (Reed's "Something went wrong with your CV
      // update"). Try again on later rounds before giving up; the base CV is never sent.
      const tries = (job.attachTries || 0) + 1;
      if (tries < 3) { await store.updateJob(job.jobId, { status: 'cv_ready', attachTries: tries, reason: '' }); this.log(`Could not attach your tailored CV for ${job.title}. Trying again next round.`); }
      else await store.updateJob(job.jobId, { status: 'skipped', attachTries: tries, reason: 'Tailored CV could not be attached' });
    }
    else if (r && r.error) { await store.updateJob(job.jobId, { status: 'apply_failed', reason: r.error.slice(0, 140) }); this.log(`Could not apply: ${job.title} (${r.error.slice(0, 80)})`); }
    else if (typeof r === 'string') await store.updateJob(job.jobId, { status: 'skipped', reason: r });
    else { await store.updateJob(job.jobId, { status: 'apply_failed', reason: 'Form could not be completed' }); this.log(`✗ Could not complete: ${job.title}`); }
    this.onChange();
  }
}
