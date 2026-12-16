// Clicking the Job-AI icon opens (or focuses) the dashboard tab, which runs the agents.
const URL = chrome.runtime.getURL('dashboard.html');

async function openDashboard(quiet) {
  const [tab] = await chrome.tabs.query({ url: URL });
  if (tab) { reloadDeadDashboard().catch(() => {}); if (quiet !== true) { await chrome.tabs.update(tab.id, { active: true }); await chrome.windows.update(tab.windowId, { focused: true }); } return; }
  // No Chrome window open (Chrome kept running after its last window closed, or started with the
  // computer): Job-AI gets its own small minimized window instead.
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  let t;
  if (!wins.length) {
    const w = await chrome.windows.create({ url: URL, state: 'minimized', focused: false }).catch(() => null);
    // Chrome can ignore "minimized" on a new window: minimize it again.
    if (w && w.state !== 'minimized') await chrome.windows.update(w.id, { state: 'minimized' }).catch(() => {});
    t = w && w.tabs && w.tabs[0];
    if (t) await chrome.tabs.update(t.id, { pinned: true }).catch(() => {});
  } else t = await chrome.tabs.create({ url: URL, pinned: true, active: quiet !== true });
  // Chrome's Memory Saver must never put this tab to sleep: the agents run in it.
  if (t) await chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => {});
  // Opened a moment too early (just after an update), Chrome shows "This page has been blocked"
  // instead of Job-AI and nothing runs. Check it really loaded, and reload it if not.
  for (const ms of [6000, 20000]) setTimeout(() => reloadDeadDashboard().catch(() => {}), ms);
}

chrome.action.onClicked.addListener(() => openDashboard());

// The setup page on tryjobai.com hands its 6-digit code over, so nobody types it. Only that site
// can message the extension (manifest externally_connectable), and only a code is accepted: the
// dashboard claims it the same way as a typed code (claimPhoneSetup) and reports back here.
const SETUP_ORIGIN = process.env.JOBAI_TEST === '1' ? /^(https:\/\/(www\.)?tryjobai\.com|http:\/\/127\.0\.0\.1(:\d+)?)$/ : /^https:\/\/(www\.)?tryjobai\.com$/;
chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
  if (!SETUP_ORIGIN.test(sender.origin || '') || !msg || msg.type !== 'jobai_setup') return false;
  (async () => {
    const code = String(msg.code || '').replace(/\D/g, '');
    const { license, pendingSetup: p } = await chrome.storage.local.get(['license', 'pendingSetup']);
    if (p && p.code === code) return reply({ state: p.state }); // the page asking how it went
    if (license && license.key) return reply({ state: 'already' }); // never replace a signed-in account
    if (code.length !== 6) return reply({ state: 'failed' });
    await chrome.storage.local.set({ pendingSetup: { code, state: 'new', at: Date.now() } });
    await openDashboard();
    reply({ state: 'new' });
  })().catch(() => reply({ state: 'failed' }));
  return true;
});
// "Open when Chrome starts" (dashboard, This computer): open the dashboard in the background and
// tell it Chrome has just started, so it carries on with the agents that were running.
// On unless the user turned it off. Left unset, it opens when agents were running as Chrome closed,
// or when Job-AI is set up and the user hasn't pressed Stop (most people close Chrome at night and
// never reopened Job-AI, so nothing was sent).
// Remembered running agents, minus any the user stopped with Stop applying (the list can lag).
const notStopped = (list, settings) => (list || []).filter((k) => !((settings && settings.userStopped) || {})[k]);
// Should Job-AI be applying now? Set up and not stopped (auto-run), or agents left running.
async function wantsToRun() {
  const { settings, runningAgents, license, cv } = await chrome.storage.local.get(['settings', 'runningAgents', 'license', 'cv']);
  const on = settings && settings.openOnStartup;
  if (!settings || on === false) return false;
  const l = license || {};
  const active = !!(l.key && ['trial', 'active'].includes(l.status) && (!l.expiresAt || new Date(l.expiresAt) > new Date()));
  const stopped = settings.userStopped || {};
  const autoRun = active && !!(cv && cv.text) && !stopped.ats;
  return on === true || !!notStopped(runningAgents, settings).length || autoRun;
}
async function onChromeStart() {
  if (!(await wantsToRun())) return;
  await chrome.storage.local.set({ startupOpen: Date.now(), startupReason: 'chrome' });
  await openDashboard(true);
  // Chrome can restore the pinned Job-AI tab before the extension is ready, leaving an error page
  // where the agents should run. A Job-AI tab with no live page behind it is loaded again.
  setTimeout(reloadDeadDashboard, 5000);
}
async function reloadDeadDashboard() {
  // A tab with no Job-AI page behind it, twice, 3 seconds apart: a healthy page that is still
  // starting up shows as not live for a moment, and reloading it then would interrupt it.
  const dead = async () => {
    const tabs = await chrome.tabs.query({ url: URL }).catch(() => []);
    if (!tabs.length || !chrome.runtime.getContexts) return [];
    const live = await chrome.runtime.getContexts({ contextTypes: ['TAB'] }).catch(() => null);
    if (!live) return [];
    const liveTabs = new Set(live.map((c) => c.tabId));
    return tabs.filter((t) => t.status === 'complete' && !liveTabs.has(t.id)).map((t) => t.id);
  };
  const first = await dead();
  if (!first.length) return;
  await new Promise((r) => setTimeout(r, 3000));
  const again = new Set(await dead());
  for (const id of first) if (again.has(id)) await chrome.tabs.reload(id).catch(() => {});
}
chrome.runtime.onStartup.addListener(onChromeStart);
// Test builds only: a test Chrome loads the extension fresh each launch, so onStartup never fires.
if (process.env.JOBAI_TEST === '1') globalThis.__jobaiChromeStart = onChromeStart;
chrome.runtime.onInstalled.addListener(async (d) => {
  if (d.reason === 'install') openDashboard();
  // People who had Job-AI before extra job sites (0.5.41) see a one-time Dashboard card about them.
  if (d.reason === 'update' && d.previousVersion) {
    const [a, b, c] = d.previousVersion.split('.').map(Number);
    const before = a < 0 || (a === 0 && (b < 5 || (b === 5 && c < 41)));
    if (before && !(await chrome.storage.local.get('extraNotice')).extraNotice) await chrome.storage.local.set({ extraNotice: 'show' });
    // Had Job-AI before the new look (0.5.92 is the first build that can announce it): one "fresh look" pop-up.
    const beforeLook = a < 0 || (a === 0 && (b < 5 || (b === 5 && c < 92)));
    if (beforeLook && !(await chrome.storage.local.get('lookNotice')).lookNotice) await chrome.storage.local.set({ lookNotice: 'show' });
  }
  // Back after an update the dashboard asked for: reopen it so the agents pick up again.
  if (d.reason === 'update' && (await chrome.storage.local.get('resumeAfterUpdate')).resumeAfterUpdate) openDashboard();
  // Reloaded or updated while agents were running (the tab closed with it): open it again quietly
  // and carry on, as after a Chrome start.
  else if (d.reason === 'update') await resumeAfterReload();
});

// A new version from the Web Store. Left alone, Chrome swaps it in as soon as the extension
// goes idle, which closes the dashboard tab (where the agents run) mid-application. So: with
// no dashboard open, update now; otherwise flag it and the dashboard updates at a safe moment.
chrome.runtime.onUpdateAvailable.addListener(async (d) => {
  const [tab] = await chrome.tabs.query({ url: URL });
  if (!tab) { chrome.runtime.reload(); return; }
  await chrome.storage.local.set({ updatePending: d.version });
});

// The Job-AI page closed (the agents run in it, so they stopped too): close the agents' working
// window so it isn't left behind. Forms waiting for the user stay; Job-AI tidies those on next start.
chrome.tabs.onRemoved.addListener(async (tabId, info) => {
  const [dash] = await chrome.tabs.query({ url: URL });
  if (dash) return;
  await reopenIfRunning(info).catch(() => {});
  const { ownWindows = {} } = await chrome.storage.session.get('ownWindows').catch(() => ({}));
  let changed = false;
  for (const [id, kind] of Object.entries(ownWindows)) {
    if (kind !== 'work') continue;
    await chrome.windows.remove(Number(id)).catch(() => {});
    delete ownWindows[id]; changed = true;
  }
  if (changed) await chrome.storage.session.set({ ownWindows }).catch(() => {});
});

// The Job-AI tab was closed while agents were running (not stopped with Stop): open it again,
// pinned and in the background, and carry on. Closing it a second time soon after means the
// user wants it closed, so it stays closed until Chrome starts again. Not when a whole window
// or Chrome is closing (Chrome start carries on then), and not while an update is applied.
async function reopenIfRunning(info) {
  if (!info) return;
  const { updatePending, resumeAfterUpdate } = await chrome.storage.local.get(['updatePending', 'resumeAfterUpdate']);
  if (updatePending || resumeAfterUpdate || !(await wantsToRun())) return;
  // A whole window closing: carry on in another open window. The last window closing is handled
  // by windows.onRemoved below (Job-AI's own minimized window).
  if (info.isWindowClosing && !(await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [])).length) return;
  const { reopenedAt = 0, keepClosed } = await chrome.storage.session.get(['reopenedAt', 'keepClosed']).catch(() => ({}));
  if (keepClosed) return;
  if (Date.now() - reopenedAt < 3 * 60 * 1000) { await chrome.storage.session.set({ keepClosed: true }).catch(() => {}); return; }
  // Wait a moment first: when the extension itself is reloaded or updated, Chrome closes this tab
  // and then this background page, and a tab opened in between flashes up and vanishes.
  await new Promise((r) => setTimeout(r, 2000));
  if ((await chrome.tabs.query({ url: URL })).length) return;
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  if (!wins.length) return;
  await chrome.storage.session.set({ reopenedAt: Date.now() }).catch(() => {});
  await chrome.storage.local.set({ startupOpen: Date.now(), startupReason: 'closed' });
  await openDashboard(true);
}

async function resumeAfterReload() {
  const { runningAgents, settings } = await chrome.storage.local.get(['runningAgents', 'settings']);
  if (!notStopped(runningAgents, settings).length || (settings && settings.openOnStartup === false)) return;
  await chrome.storage.local.set({ startupOpen: Date.now(), startupReason: 'update' });
  await openDashboard(true);
}
if (process.env.JOBAI_TEST === '1') globalThis.__jobaiAfterReload = resumeAfterReload;

// Chrome's last window closed. With the "background" permission Chrome keeps running (and starts
// with the computer), so Job-AI carries on applying in its own minimized window. Closing that
// window again within 3 minutes leaves it closed until Chrome next starts. Not while updating.
chrome.windows.onRemoved.addListener(async () => {
  try {
    await new Promise((r) => setTimeout(r, 2000));
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [{}]);
    if (wins.length || (await chrome.tabs.query({ url: URL })).length) return;
    const { updatePending, resumeAfterUpdate } = await chrome.storage.local.get(['updatePending', 'resumeAfterUpdate']);
    if (updatePending || resumeAfterUpdate || !(await wantsToRun())) return;
    const { reopenedAt = 0, keepClosed } = await chrome.storage.session.get(['reopenedAt', 'keepClosed']).catch(() => ({}));
    if (keepClosed) return;
    if (Date.now() - reopenedAt < 3 * 60 * 1000) { await chrome.storage.session.set({ keepClosed: true }).catch(() => {}); return; }
    await chrome.storage.session.set({ reopenedAt: Date.now() }).catch(() => {});
    await chrome.storage.local.set({ startupOpen: Date.now(), startupReason: 'chrome_closed' });
    await openDashboard(true);
  } catch (_) {}
});
