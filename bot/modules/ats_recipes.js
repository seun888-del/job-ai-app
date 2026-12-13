// Site recipes for the company-site form filler: which hiring system a link belongs to,
// which ones we fill, which are switched off, and the buttons and words each one uses.
// The built-in copy below is what every version ships with. The Chrome extension also
// fetches changes from our server (GET /v1/ats-recipes), so a site that renames a button
// or changes its "thank you" wording is fixed in minutes, not after a Web Store review.
//
// Server changes are DATA only: strings, selectors and regex sources, checked here before
// use. Anything malformed is dropped and the built-in value stays. No code is ever loaded.

const DEFAULTS = Object.freeze({
  // URL substring -> hiring system, first match wins.
  detect: [
    ['greenhouse.io', 'greenhouse'], ['boards.greenhouse', 'greenhouse'],
    ['lever.co', 'lever'], ['jobs.lever', 'lever'],
    ['ashbyhq.com', 'ashby'], ['smartrecruiters.com', 'smartrecruiters'], ['workable.com', 'workable'],
    ['breezy.hr', 'breezy'], ['teamtailor.com', 'teamtailor'], ['recruitee.com', 'recruitee'],
    ['pinpointhq.com', 'pinpoint'], ['careers-page.com', 'manatal'], ['bamboohr.com', 'bamboohr'],
    ['jobvite.com', 'jobvite'], ['hire.jobvite', 'jobvite'], ['jazz.co', 'jazz'], ['hire.jazz', 'jazz'],
    ['workday', 'workday'], ['myworkdayjobs.com', 'workday'], ['taleo.net', 'taleo'],
    ['successfactors', 'successfactors'], ['sap.com/careers', 'successfactors'], ['icims.com', 'icims'],
    ['adp.com', 'adp'], ['workforcenow.adp', 'adp'], ['rippling.com', 'rippling'], ['personio.', 'personio'],
    ['aptrack.co', 'aptrack'],
  ],
  // Filled without an account.
  supported: ['greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable', 'breezy', 'teamtailor', 'recruitee', 'pinpoint', 'bamboohr', 'jobvite', 'jazz', 'manatal', 'aptrack'],
  // Need the candidate to have an account first: skipped.
  account_required: ['workday', 'taleo', 'successfactors', 'adp', 'icims', 'oracle', 'rippling'],
  // Switched off, with the skip reason the user sees.
  off: { smartrecruiters: 'site blocks automated forms' },
  // Sites the server switches back on. Only 0.5.136+ reads this (older builds ignore unknown
  // keys), so a site can be turned on just for builds that fill it properly.
  enable: [],
  // Show an advert page first, with an Apply button that opens the form.
  apply_click: ['greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable', 'breezy', 'teamtailor', 'recruitee', 'manatal'],
  apply_buttons: [
    'button:has-text("I\'m interested")', 'a:has-text("I\'m interested")',
    'a:has-text("Apply for this job")', 'button:has-text("Apply for this job")',
    'a:has-text("Apply for this position")', 'button:has-text("Apply for this position")',
    'a:has-text("Apply now")', 'button:has-text("Apply now")',
    'button:has-text("Apply")', 'a:has-text("Apply")',
    '.application-button', '[data-qa="btn-apply-bottom"]',
  ],
  // An Apply button with these words signs in somewhere else: never pressed.
  apply_skip: 'linkedin|indeed|google|facebook|seek|sign ?in|log ?in',
  next_buttons: [
    'button:has-text("Next")', 'spl-button:has-text("Next")', 'button:has-text("Continue")',
    'button:has-text("Next step")', 'button:has-text("Next Step")',
    'button:has-text("Next: ")', '[data-qa="btn-next"]',
    'button[type="button"]:has-text("Next")',
  ],
  submit_buttons: [
    'button[type="submit"]', 'input[type="submit"]',
    'button:has-text("Submit application")', 'button:has-text("Submit Application")',
    'button:has-text("Submit")', 'button:has-text("Send application")',
    '[data-qa="btn-submit"]', '.submit-btn',
  ],
  submit_extra: { greenhouse: ['button:has-text("Submit Application")'], lever: ['button:has-text("Submit your application")'], smartrecruiters: ['spl-button:has-text("Submit")', 'oc-button:has-text("Submit")'] },
  // Read against the page text in lower case.
  success: "application (received|submitted|sent)|application (has been|was) (received|submitted|sent)|your application is in\\b|thank you for (applying|your application)|thanks for (applying|your application)|successfully applied|successfully submitted|we('| ha)ve received your|application complete",
  validation: 'please select|please (fill|complete)|this field is required|is required\\b|please provide|please enter',
  email_code: 'verification code (was|has been) sent|enter the \\d+-character code|security code',
  human_check: 'verify you are human',
  // An error or empty page after Submit: the form going away does NOT mean it was sent.
  error_page: "something went wrong|an error (has )?occurred|error processing|page not found|\\b404\\b|session (has )?expired|access denied|unable to (submit|process)",
});

const ARR_LIMIT = 80, STR_LIMIT = 300, KEY = /^[a-z][a-z0-9_]{1,30}$/;
const str = (s) => typeof s === 'string' && s.length > 0 && s.length <= STR_LIMIT;
const strList = (a) => Array.isArray(a) && a.length <= ARR_LIMIT && a.every(str);
// Regex sources may be longer than other strings, and must compile.
const reStr = (s) => typeof s === 'string' && s.length > 0 && s.length <= 1200 && (() => { try { new RegExp(s); return true; } catch (_) { return false; } })();

const CHECKS = {
  detect: (v) => Array.isArray(v) && v.length <= ARR_LIMIT && v.every((p) => Array.isArray(p) && p.length === 2 && str(p[0]) && KEY.test(p[1])),
  supported: (v) => strList(v) && v.every((k) => KEY.test(k)),
  account_required: (v) => strList(v) && v.every((k) => KEY.test(k)),
  enable: (v) => Array.isArray(v) && v.length <= ARR_LIMIT && v.every((k) => typeof k === 'string' && KEY.test(k)),
  off: (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= ARR_LIMIT && Object.entries(v).every(([k, r]) => KEY.test(k) && str(r)),
  apply_click: (v) => strList(v) && v.every((k) => KEY.test(k)),
  apply_buttons: strList, next_buttons: strList, submit_buttons: strList,
  submit_extra: (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([k, a]) => KEY.test(k) && strList(a)),
  apply_skip: reStr, success: reStr, validation: reStr, email_code: reStr, human_check: reStr, error_page: reStr,
};

let active = DEFAULTS, activeVersion = 0;

// Apply a recipe from the server: { version, recipe: { key: value } }. Each key replaces the
// built-in one only when it passes its check. Returns the keys that were taken.
function set(remote) {
  const r = remote && typeof remote === 'object' ? (remote.recipe || remote) : null;
  const taken = [];
  const next = { ...DEFAULTS };
  if (r && typeof r === 'object') {
    for (const [k, check] of Object.entries(CHECKS)) {
      if (r[k] === undefined) continue;
      if (check(r[k])) { next[k] = r[k]; taken.push(k); }
    }
  }
  active = Object.freeze(next);
  activeVersion = taken.length ? (+(remote && remote.version) || 0) : 0;
  return taken;
}
function get() { return active; }
function version() { return activeVersion; }
function reset() { active = DEFAULTS; activeVersion = 0; }

function detect(url) {
  const u = String(url || '').toLowerCase();
  for (const [needle, ats] of active.detect) if (u.includes(needle.toLowerCase())) return ats;
  return 'generic';
}
const has = (list, ats) => (active[list] || []).includes(ats);
// Why this hiring system is skipped right now ('' = it is not).
function offReason(ats) {
  if (has('enable', ats)) return has('account_required', ats) ? 'need a site account' : '';
  if (active.off && Object.prototype.hasOwnProperty.call(active.off, ats)) return active.off[ats];
  if (has('account_required', ats)) return 'need a site account';
  return '';
}

module.exports = { DEFAULTS, set, get, version, reset, detect, has, offReason, _regexOk: reStr };
