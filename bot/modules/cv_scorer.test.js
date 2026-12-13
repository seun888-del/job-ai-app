// Run: node bot/modules/cv_scorer.test.js
// The match check: word forms count ("picking and packing" = "pick and pack"), but scattered or
// different words don't; checks and conditions of the job are never must-haves.
process.env.JOBBOT_USERDATA = process.env.JOBBOT_USERDATA || require('os').tmpdir();
const s = require('./cv_scorer');

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; console.log('FAIL', name); } };

const WH = `Warehouse Operative, Amazon. Pick and pack 150+ items an hour using handheld scanners.
Load and unload trailers and check deliveries against paperwork. Received pallets, checked stock and put it away.
Counterbalance forklift licence (RTITB, 2024); full UK driving licence; manual handling certificate. Stock control.`.toLowerCase();
const CS = `Customer Service Advisor. Handle 60+ inbound calls and live chats a day about orders, returns and payments.
Log every contact on Salesforce. Resolve complaints and arrange refunds. Scheduling interviews for managers.`.toLowerCase();
const cov = (cv, term, alts = []) => s.matchFit(cv, [{ term, essential: true, alts }, { term: 'zzqq unrelated', essential: true, alts: [] }], 'wide').essOk >= 1;

// Word forms that should count
ok('picking and packing', cov(WH, 'picking and packing'));
ok('loading and unloading', cov(WH, 'loading and unloading'));
ok('FLT Counterbalance licence', cov(WH, 'FLT Counterbalance licence'));
ok('forklift license (US spelling)', cov(WH, 'forklift license'));
ok('handheld scanner', cov(WH, 'handheld scanner'));
ok('stock controls', cov(WH, 'stock controls'));
ok('resolving complaints', cov(CS, 'resolving complaints'));
ok('interview scheduling', cov(CS, 'interview scheduling'));
ok('live chat', cov(CS, 'live chat'));

// Must NOT count: missing words, scattered words, different meaning, short words
ok('not: reach truck licence', !cov(WH, 'reach truck licence'));
ok('not: pallet trucks', !cov(WH, 'pallet trucks'));
ok('not: outbound calls', !cov(CS, 'outbound calls'));
ok('not: sales targets', !cov(CS, 'sales targets'));
ok('not: account management', !cov(CS, 'account management'));
ok('not: SQL', !cov(WH, 'SQL'));
ok('not: payments manager (scattered)', !cov(CS + ' ' + 'x '.repeat(30) + 'manager', 'payments manager'));
ok('not: HGV licence', !cov(WH, 'HGV licence'));
ok('not: 5 words', !s.formsCovered(WH, 'pick pack load unload trailers'));

// Checks and conditions are not skills
const not = ['18 years old', 'be at least 18 years old', 'aged 18 or over', 'right to work in the uk', 'eligibility to live and work in in the uk',
  'permanent uk resident', 'enhanced dbs disclosure check or overseas equivalent', 'basic dbs', 'safety boots', 'high visibility clothing', 'hi vis',
  'ppe compliance', 'own transport', 'shift work', 'working weekends', 'physical fitness', 'working in a chilled area', 'handling pork alcohol and tobacco',
  'basic english skills', 'english', 'strong command of english', 'english language proficiency', 'have basic numeracy and english skills', 'basic numeracy'];
for (const t of not) ok('not a skill: ' + t, s.notCvSkill(t));
const real = ['german', 'fluent german and english', 'french language proficiency', 'qts in english', 'english literature degree', 'forklift licence',
  'full uk driving licence', 'stock control', 'supporting residents with personal care', 'stock availability', 'security clearance', 'sc clearance',
  'customer service', 'salesforce', 'payroll', 'cipd level 3', 'data entry', 'teaching english as a foreign language', 'freezer operations'];
for (const t of real) ok('real skill kept: ' + t, !s.notCvSkill(t));

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
