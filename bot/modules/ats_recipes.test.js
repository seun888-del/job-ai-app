// Run: node bot/modules/ats_recipes.test.js
// Site recipes: built-in copy works alone; server changes apply only when valid; bad data
// never breaks the filler.
const assert = require('assert');
const R = require('./ats_recipes');

let n = 0;
const t = (name, fn) => { R.reset(); fn(); n++; console.log('ok', name); };

t('built-in detection and lists', () => {
  assert.equal(R.detect('https://job-boards.greenhouse.io/acme/jobs/1'), 'greenhouse');
  assert.equal(R.detect('https://acme.wd3.myworkdayjobs.com/en-GB/x'), 'workday');
  assert.equal(R.detect('https://example.com/careers'), 'generic');
  assert.ok(R.has('supported', 'lever'));
  assert.equal(R.offReason('workday'), 'need a site account');
  assert.equal(R.offReason('smartrecruiters'), 'site blocks automated forms');
  assert.equal(R.offReason('greenhouse'), '');
  assert.ok(new RegExp(R.get().success).test('thank you for applying'));
  assert.equal(R.version(), 0);
});

t('server can switch a site off and back on', () => {
  R.set({ version: 5, recipe: { off: { greenhouse: 'site is down', smartrecruiters: 'site blocks automated forms' } } });
  assert.equal(R.offReason('greenhouse'), 'site is down');
  assert.equal(R.version(), 5);
  R.set({ version: 6, recipe: { off: {} } });
  assert.equal(R.offReason('greenhouse'), '');
  assert.equal(R.offReason('smartrecruiters'), '', 'empty off list turns SmartRecruiters on too');
});

t('server can add a site and new wording', () => {
  R.set({ version: 7, recipe: { detect: [['tribepad.com', 'tribepad'], ...R.DEFAULTS.detect], supported: [...R.DEFAULTS.supported, 'tribepad'], success: 'all done, thanks' } });
  assert.equal(R.detect('https://tesco.tribepad.com/v2/job/1'), 'tribepad');
  assert.ok(R.has('supported', 'tribepad'));
  assert.ok(new RegExp(R.get().success).test('all done, thanks'));
  assert.ok(R.get().submit_buttons.length > 3, 'untouched keys keep the built-in copy');
});

t('bad values are dropped, built-in kept', () => {
  const taken = R.set({ version: 8, recipe: { success: '(unclosed', supported: 'greenhouse', off: { 'Bad Key!': 'x' }, apply_buttons: new Array(500).fill('a'), detect: [['x']], evil: 'code()' } });
  assert.deepEqual(taken, []);
  assert.equal(R.version(), 0);
  assert.equal(R.get().success, R.DEFAULTS.success);
  assert.ok(R.has('supported', 'greenhouse'));
});

t('nothing from the server means built-in', () => {
  R.set(null); assert.deepStrictEqual(R.get(), R.DEFAULTS);
  R.set({ version: 0, recipe: {} }); assert.equal(R.detect('https://jobs.lever.co/a/b'), 'lever');
});



t('enable turns a site on only for builds that read it', () => {
  assert.equal(R.offReason('smartrecruiters'), 'site blocks automated forms');
  R.set({ version: 9, recipe: { enable: ['smartrecruiters'] } });
  assert.equal(R.offReason('smartrecruiters'), '');
  assert.equal(R.offReason('workday'), 'need a site account');
  R.set({ version: 10, recipe: { enable: ['Bad Key!'] } });
  assert.equal(R.offReason('smartrecruiters'), 'site blocks automated forms');
});
console.log(`all ok (${n})`);
