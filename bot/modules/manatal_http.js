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
  const data = {}, open = [], media = [], history = [];
  let resumeField = null;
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
    if (kind === 'boolean') v = v === true || /^(yes|true|1)$/i.test(String(v));
    if (kind === 'single_choice' && options.length) { const o = options.find((x) => x.text.toLowerCase() === String(v).toLowerCase()); if (!o) { if (f.is_required) open.push(label); continue; } v = o.text; }
    data[f.id] = v;
  }
  if (media.length) return { ok: false, reason: 'needs_media', questions: media };
  if (history.length) return { ok: false, reason: 'needs_form', questions: history };
  if (open.length) return { ok: false, reason: 'needs_you', questions: open };
  if (resumeField && resumeField.is_required && !(cvPath && fs.existsSync(cvPath)) && !dryRun) return { ok: false, reason: 'no_cv' };
  if (dryRun) return { ok: true, dryRun: true, endpoint: formApi, fields: Object.keys(data).length };

  const csrf = () => cookies.get('csrftoken') || (typeof document !== 'undefined' ? ((document.cookie || '').match(/csrftoken=([^;]+)/) || [])[1] : '') || '';
  const jsonHeaders = () => ({ 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*', ...(csrf() ? { 'X-CSRFToken': csrf() } : {}) });

  // 4. The CV: an upload slot, then the file to storage.
  const checksums = {};
  if (resumeField && cvPath && fs.existsSync(cvPath)) {
    try {
      const raw = fs.readFileSync(cvPath);
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      const filename = path.basename(cvPath);
      const type = /\.docx$/i.test(filename) ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : /\.doc$/i.test(filename) ? 'application/msword' : 'application/pdf';
      const md5 = md5Base64(bytes);
      const pr = await req(`${SITE}/api/v1.0/jobs/apply-by-career-page-resume-get-presigned-url/`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ filename, content_md5: md5, content_type: type }) });
      if (!pr.ok) return { ok: false, reason: 'cv_upload_failed', status: pr.status };
      const slot = await pr.json();
      const fd = new FormData();
      for (const [k, v] of Object.entries(slot.fields || {})) fd.append(k, v);
      fd.append('file', new Blob([bytes], { type }), filename);
      const up = await fetch(slot.url, { method: 'POST', body: fd });
      if (!up.ok) return { ok: false, reason: 'cv_upload_failed', status: up.status };
      data[resumeField.id] = slot.fields.key;
      checksums[slot.fields.key] = md5;
    } catch (e) { return { ok: false, reason: 'cv_upload_failed', detail: e.message }; }
  }

  // 5. The application.
  try {
    const r = await req(formApi, { method: 'POST', headers: jsonHeaders(),
      body: JSON.stringify({ application_data: data, upload_checksums: checksums, application_metadata: { source: 'null', job_portal_slug: 'null', source_reference: 'null' } }) });
    const t = await r.text();
    if (r.ok) return { ok: true, submitted: true, status: r.status };
    return { ok: false, reason: r.status === 400 ? 'rejected' : 'unconfirmed', status: r.status, detail: t.slice(0, 200) };
  } catch (e) { return { ok: false, reason: 'network', detail: e.message }; }
}

module.exports = { submitManatal, parseUrl };
