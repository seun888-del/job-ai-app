/**
 * manatal_http.js
 * Manatal (careers-page.com) applications over plain HTTP, no browser. Manatal's form is a small
 * page that talks to its own JSON API, with no captcha and no hidden fields, so this sends what
 * the page sends:
 *   1. GET  api.manatal.com/open/v3/career-page/{co}/jobs/   -> the job's id (from its hash)
 *   2. GET  careers-page.com/api/v1.0/jobs/{id}/application-form/ -> the fields
 *   3. POST .../apply-by-career-page-resume-get-presigned-url/, POST to storage -> the CV
 *   4. POST .../application-form/  { application_data }      -> the application
 * Same result shape as submitRecruitee. A required field the profile (or `ask`) can't answer is
 * never guessed: needs_you.
 */
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const SITE = 'https://www.careers-page.com';

// Job URL -> { company, hash }. Shapes: careers-page.com/{co}/job/{HASH}[/apply] and {co}.careers-page.com/...
function parseUrl(url) {
  let m = String(url || '').match(/^https?:\/\/(?:www\.)?careers-page\.com\/([A-Za-z0-9_-]+)\/job\/([A-Za-z0-9]+)/i);
  if (m) return { company: m[1], hash: m[2] };
  m = String(url || '').match(/^https?:\/\/([a-z0-9-]+)\.careers-page\.com\/(?:jobs?)\/([A-Za-z0-9-]+)/i);
  return m ? { company: m[1], hash: m[2] } : null;
}

// MD5 (base64) for the storage checksum; shared with the Pinpoint sender.
const { md5Base64 } = require('./pinpoint_http');

function kindOf(f) {
  const t = String(f.client_field_field_type || f.response_type || '').toLowerCase();
  if (f.field_type === 'resume') return 'resume';
  // A custom upload slot ("Resume - please attach...", a video): a file, never a text question.
  if (f.field_type === 'attachment') return 'file';
  // Manatal's own work history and education sections: lists of entries, not a text answer.
  if (f.field_type === 'experiences' || f.field_type === 'educations') return 'history';
  if (/file|upload|attachment|video/.test(t)) return 'file';
  if (/bool|checkbox|yes_no/.test(t)) return 'boolean';
  if (/date/.test(t)) return 'date';
  if (/int|number|float|decimal/.test(t)) return 'number';
  if (/dropdown|choice|select|radio|multiple/.test(t) || (f.client_field_answer_choices || []).length) return 'single_choice';
  if (/long|text_area|textarea/.test(t)) return 'text';
  return 'string';
}

// Manatal's own form sends some answers as ids from its lists, not as text (its application-form.js):
// nationality and languages are ids, salaries come with a currency id and a pay frequency, and
// number fields take a plain number. Sending text there gets the application refused (HTTP 400).
const lookupCache = {};
async function lookup(kind) {
  if (lookupCache[kind]) return lookupCache[kind];
  try { const r = await fetch(`${SITE}/api/v1.0/${kind}/`, { headers: { Accept: 'application/json' } }); lookupCache[kind] = r.ok ? await r.json() : []; }
  catch (_) { lookupCache[kind] = []; }
  return lookupCache[kind];
}
const NATION_ALIAS = { uk: 'united kingdom', 'u.k.': 'united kingdom', england: 'united kingdom', scotland: 'united kingdom', wales: 'united kingdom', 'northern ireland': 'united kingdom', english: 'british', scottish: 'british', welsh: 'british', usa: 'united states', us: 'united states', america: 'united states', american: 'american' };
// "British", "UK", "Nigerian / British" -> Manatal nationality ids ("81" or "166,81"); null if any part is unknown.
function nationalityIds(answer, list) {
  const parts = String(answer || '').split(/\s*(?:,|\/|&|\band\b)\s*/i).map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!parts.length || !list.length) return null;
  const ids = [];
  for (const p0 of parts) {
    const p = NATION_ALIAS[p0] || p0;
    const hit = list.find((n) => String(n.demonym || '').toLowerCase() === p || String(n.common_name || '').toLowerCase() === p);
    if (!hit) return null;
    if (!ids.includes(hit.id)) ids.push(hit.id);
  }
  return ids.join(',');
}
function languageIds(answer, list) {
  const parts = String(answer || '').split(/\s*(?:,|\/|&|\band\b)\s*/i).map((x) => x.replace(/\(.*?\)/g, '').trim().toLowerCase()).filter(Boolean);
  if (!parts.length || !list.length) return null;
  const ids = [];
  for (const p of parts) { const hit = list.find((l) => String(l.name || '').toLowerCase() === p); if (!hit) return null; if (!ids.includes(hit.id)) ids.push(hit.id); }
  return ids.join(',');
}
// "£32,000", "32k", "30000 - 35000", "5 years" -> 32000 / 32000 / 30000 / 5; null when there is no clear number.
function plainNumber(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  const m = String(v || '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(k\b)?/i);
  if (!m) return null;
  const n = parseFloat(m[1]) * (m[2] ? 1000 : 1);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}
const RESUME_LABEL = /\b(resume|r[eé]sum[eé]|cv|curriculum vitae)\b/i;

async function submitManatal({ url, applicant = {}, cvPath, coverLetter, dryRun, ask, answerFn }) {
  const p = parseUrl(url);
  if (!p) return { ok: false, reason: 'unparseable_manatal_url' };
  const inNode = typeof process !== 'undefined' && !!(process.versions && process.versions.node);
  const cookies = new Map();
  const take = (r) => { const raw = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : []; for (const s of raw) { const [kv] = s.split(';'); const i = kv.indexOf('='); if (i > 0) cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); } };
  const req = (u, o = {}) => {
    const h = { ...(o.headers || {}) };
    if (inNode) { h['User-Agent'] = UA; if (cookies.size) h.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
    return fetch(u, { credentials: 'include', ...o, headers: h }).then((r) => { take(r); return r; });
  };

  // 1. The job's id, and that it's still open.
  let jobId;
  try {
    let next = `https://api.manatal.com/open/v3/career-page/${encodeURIComponent(p.company)}/jobs/?page_size=100`;
    for (let i = 0; next && i < 5 && !jobId; i++) {
      const r = await fetch(next, { headers: { Accept: 'application/json' } });
      if (!r.ok) return { ok: false, reason: r.status === 404 ? 'closed' : 'form_unavailable', status: r.status };
      const d = await r.json();
      const j = (d.results || []).find((x) => String(x.hash) === p.hash || String(x.id) === p.hash);
      if (j) jobId = j.id;
      next = d.next || null;
    }
  } catch (e) { return { ok: false, reason: 'network', detail: e.message }; }
  if (!jobId) return { ok: false, reason: 'closed' };

  // 2. The form's fields (and the session cookie the page would have).
  const formApi = `${SITE}/api/v1.0/jobs/${jobId}/application-form/`;
  let fields;
  try {
    await req(`${SITE}/${p.company}/job/${p.hash}/apply`, { headers: { Accept: 'text/html' } }).catch(() => null);
    const r = await req(formApi, { headers: { Accept: 'application/json' } });
    if (!r.ok) return { ok: false, reason: r.status === 404 ? 'closed' : 'form_unavailable', status: r.status };
    fields = await r.json();
  } catch (e) { return { ok: false, reason: 'network', detail: e.message }; }
  if (!Array.isArray(fields) || !fields.length) return { ok: false, reason: 'no_form' };

  // 3. Answers, before anything is uploaded or sent.
  const name = `${applicant.firstName || ''} ${applicant.lastName || ''}`.trim();
  if (!name || !applicant.email) return { ok: false, reason: 'missing_name_or_email' };
  const data = {}, open = [], media = [], history = [], extra = {};
  let resumeField = null, cvAttachment = null;
  for (const f of fields) {
    const label = String(f.label || '').replace(/\s+/g, ' ').trim();
    const slug = String(f.client_field_slug || '').toLowerCase();
    const kind = kindOf(f);
    if (kind === 'resume') { resumeField = f; continue; }
    // The applicant's own details, by the field's built-in name or its label.
    const own = slug === 'full_name' || /^(full )?name$/i.test(label) ? name
      : slug === 'first_name' || /^first name$/i.test(label) ? applicant.firstName
      : slug === 'last_name' || /^(last name|surname)$/i.test(label) ? applicant.lastName
      : slug === 'email' || /^e-?mail/i.test(label) ? applicant.email
      : slug === 'phone_number' || /phone|mobile/i.test(label) ? applicant.phone
      // The tailored cover letter is written after this check (dry run), so it counts as answered.
      : slug === 'description' || /cover(ing)? letter/i.test(label) ? (coverLetter || (dryRun ? 'cover letter' : ''))
      : /linkedin/i.test(label) ? (applicant.linkedin || '')
      : slug === 'address' || /^address$/i.test(label) ? (applicant.address || '')
      : /^(location|city|town|current location|where (do you live|are you based)\??)$/i.test(label) ? (applicant.location || '')
      : /^post ?code|^zip/i.test(label) ? ((String(applicant.address || '').match(/([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})/i) || [])[1] || '').toUpperCase()
      : undefined;
    if (own !== undefined) { if (own) data[f.id] = own; else if (f.is_required) open.push(label); continue; }
    // An upload slot asking for the CV ("Resume - please attach..."): the tailored CV goes there,
    // the same way the page uploads it. Any other required upload (a video) can't be done.
    if (kind === 'file' && RESUME_LABEL.test(label) && !cvAttachment) { cvAttachment = f; continue; }
    if (kind === 'file') { if (f.is_required) media.push(label); continue; }
    if (kind === 'history') { if (f.is_required) history.push(label); continue; }
    const options = (f.client_field_answer_choices || []).map((c) => ({ id: c.id != null ? c.id : c, text: String(c.label || c.value || c.text || c.name || c) }));
    const asked = { id: f.id, kind: kind === 'string' ? 'string' : kind, body: label, open_question_options: options.map((o) => ({ id: o.id, body: o.text })) };
    let a = answerFn ? answerFn(asked, applicant) : { unknown: true };
    if (a.unknown && options.length && options.length <= 3 && options.every((o) => /^(yes|no)$/i.test(o.text.trim())) && answerFn) {
      const b = answerFn({ ...asked, kind: 'boolean' }, applicant);
      if (!b.unknown && b.answer != null) { const o = options.find((x) => (b.answer === true ? /^yes$/i : /^no$/i).test(x.text.trim())); if (o) a = { answer: o.text }; }
    }
    if (a.unknown && typeof ask === 'function' && f.is_required && kind !== 'date') {
      try { const v = await ask({ ...asked, unknown: true, options: options.map((o) => ({ id: o.id, text: o.text })) }); if (v != null && v !== '') a = { answer: v }; } catch (_) {}
    }
    if (a.unknown || a.answer == null || a.answer === '') { if (f.is_required) open.push(label); continue; }
    let v = a.answer;
    // Values Manatal only takes as ids or plain numbers (see lookup above).
    if (slug === 'nationalities') { v = nationalityIds(applicant.nationality || (applicant.britishCitizen === true ? 'British' : v), await lookup('nationalities')); if (!v) { if (f.is_required) open.push(label); continue; } data[f.id] = v; continue; }
    if (slug === 'languages') { v = languageIds(v, await lookup('languages')); if (!v) { if (f.is_required) open.push(label); continue; } data[f.id] = v; continue; }
    if (slug === 'industries') { if (f.is_required) open.push(label); continue; }
    if (kind === 'number' || slug === 'current_salary' || slug === 'expected_salary' || slug === 'years_of_experience') {
      const n = plainNumber(v); if (n == null) { if (f.is_required) open.push(label); continue; }
      data[f.id] = n;
      if (slug === 'current_salary' || slug === 'expected_salary') {
        const where = String(applicant.country || '').toLowerCase();
        const code = /united states|\busa?\b|america/.test(where) ? 'USD' : /canada/.test(where) ? 'CAD' : 'GBP';
        const cur = (await lookup('currencies')).find((c) => c.code === code);
        const pre = slug === 'current_salary' ? 'current' : 'expected';
        if (cur) extra[pre + '_currency'] = cur.id;
        extra[pre + '_frequency'] = n >= 1000 ? 'year' : 'hour';
      }
      continue;
    }
    if (kind === 'boolean') v = v === true || /^(yes|true|1)$/i.test(String(v));
    if (kind === 'single_choice' && options.length) { const o = options.find((x) => x.text.toLowerCase() === String(v).toLowerCase()); if (!o) { if (f.is_required) open.push(label); continue; } v = o.text; }
    data[f.id] = v;
  }
  if (media.length) return { ok: false, reason: 'needs_media', questions: media };
  if (history.length) return { ok: false, reason: 'needs_form', questions: history };
  if (open.length) return { ok: false, reason: 'needs_you', questions: open };
  if ((resumeField || cvAttachment) && (resumeField || cvAttachment).is_required && !(cvPath && fs.existsSync(cvPath)) && !dryRun) return { ok: false, reason: 'no_cv' };
  if (dryRun) return { ok: true, dryRun: true, endpoint: formApi, fields: Object.keys(data).length };

  const csrf = () => cookies.get('csrftoken') || (typeof document !== 'undefined' ? ((document.cookie || '').match(/csrftoken=([^;]+)/) || [])[1] : '') || '';
  const jsonHeaders = () => ({ 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*', ...(csrf() ? { 'X-CSRFToken': csrf() } : {}) });

  // 4. The CV: an upload slot, then the file to storage.
  const checksums = {};
  // Uploaded the way the page does it: a signed slot (the resume endpoint for the CV field, the
  // attachment endpoint for an upload slot), then the file to storage with its MD5 and type.
  const uploadCv = async (endpoint) => {
    const raw = fs.readFileSync(cvPath);
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const filename = path.basename(cvPath);
    const type = /\.docx$/i.test(filename) ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : /\.doc$/i.test(filename) ? 'application/msword' : 'application/pdf';
    const md5 = md5Base64(bytes);
    const pr = await req(`${SITE}/api/v1.0/jobs/${endpoint}/`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ filename, content_md5: md5, content_type: type }) });
    if (!pr.ok || pr.status === 202) throw Object.assign(new Error('slot'), { status: pr.status });
    const slot = await pr.json();
    const fd = new FormData();
    for (const [k, v] of Object.entries(slot.fields || {})) fd.append(k, v);
    if (!(slot.fields || {})['Content-MD5']) fd.append('Content-MD5', md5);
    if (!(slot.fields || {})['Content-Type']) fd.append('Content-Type', type);
    fd.append('file', new Blob([bytes], { type }), filename);
    const up = await fetch(slot.url, { method: 'POST', body: fd });
    if (!up.ok) throw Object.assign(new Error('upload'), { status: up.status });
    checksums[slot.fields.key] = md5;
    return slot.fields.key;
  };
  if ((resumeField || cvAttachment) && cvPath && fs.existsSync(cvPath)) {
    try {
      if (resumeField) data[resumeField.id] = await uploadCv('apply-by-career-page-resume-get-presigned-url');
      if (cvAttachment) data[cvAttachment.id] = [await uploadCv('apply-by-career-page-attachment-get-presigned-url')];
    } catch (e) { return { ok: false, reason: 'cv_upload_failed', status: e.status, detail: e.message }; }
  }

  // 5. The application.
  try {
    const r = await req(formApi, { method: 'POST', headers: jsonHeaders(),
      // No application_metadata: the page only sends it when it has a real source to report.
      body: JSON.stringify({ application_data: { ...data, ...extra }, upload_checksums: checksums }) });
    const t = await r.text();
    if (r.ok) return { ok: true, submitted: true, status: r.status };
    return { ok: false, reason: r.status === 400 ? 'rejected' : 'unconfirmed', status: r.status, detail: t.slice(0, 200) };
  } catch (e) { return { ok: false, reason: 'network', detail: e.message }; }
}

module.exports = { submitManatal, parseUrl, _test: { nationalityIds, languageIds, plainNumber } };
