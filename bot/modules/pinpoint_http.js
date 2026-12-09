/**
 * pinpoint_http.js
 * Pinpoint applications over plain HTTP, no browser. Pinpoint's form is a plain Rails form with no
 * captcha (when the employer has "careers_site_form_captchas" off), no hidden trap fields and no
 * device checks, so this sends exactly what the page sends:
 *   1. GET  {posting}/applications/new                 -> session cookie, form token, questions
 *   2. POST /rails/active_storage/direct_uploads, PUT  -> the CV (Rails' standard file upload)
 *   3. POST {posting}/applications                     -> the application
 * Employers with the captcha switched on are left to the normal form filler (reason 'captcha').
 * Same result shape as submitRecruitee ({ ok, submitted } / { ok:false, reason, questions }).
 * A required question the profile (or `ask`) can't answer is never guessed: needs_you.
 */
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const decode = (s) => String(s || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const plain = (s) => decode(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// Pinpoint posting URL -> its form URL.
function formUrlFor(url) {
  const u = new URL(url);
  if (!/\.pinpointhq\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^(.*\/postings\/[0-9a-f-]{8,})/i);
  return m ? `${u.origin}${m[1]}/applications/new` : null;
}

// Reads the form: token, action, which personal fields are required, and the employer's questions
// (Pinpoint keeps each question's details as JSON next to the field it draws).
function parseForm(html) {
  const start = html.indexOf('id="application-form"');
  if (start < 0) return null;
  const tag = html.slice(html.lastIndexOf('<form', start), html.indexOf('>', start) + 1);
  const action = decode((tag.match(/\saction="([^"]+)"/) || [])[1] || '');
  const token = decode((html.slice(start).match(/name="authenticity_token" value="([^"]+)"/) || [])[1] || '');
  const csrf = decode((html.match(/<meta name="csrf-token" content="([^"]+)"/) || [])[1] || token);
  const captcha = /"careers_site_form_captchas":true/.test(html) || /g-recaptcha|h-captcha|hcaptcha|cf-turnstile/i.test(html);
  const comps = [];
  for (const m of html.matchAll(/data-component-name="([^"]+)"[^>]*>([\s\S]*?)<\/script>/g)) {
    if (!/^Shared::Form::/.test(m[1])) continue;
    try { comps.push({ name: m[1], props: JSON.parse(m[2]) }); } catch (_) {}
  }
  const questions = [];
  for (const c of comps) {
    const d = c.props.questionDetails;
    if (!d || d.index == null) continue;
    // Questions shown only after another answer: left out (Pinpoint doesn't require hidden ones).
    if (c.props.conditionalQuestionParentQuestionId) continue;
    const t = String(d.questionType || '').toLowerCase();
    const kind = t === 'boolean' ? 'boolean' : t === 'number' ? 'number' : t === 'date' ? 'date' : t === 'long_text' ? 'text'
      : /choice|select|dropdown/.test(t) ? 'single_choice' : /file|upload|video/.test(t) ? 'file' : /text/.test(t) ? 'string' : 'other';
    const options = (c.props.options || []).map((o) => ({ id: o.value, text: String(o.label || o.textEn || o.value) }));
    questions.push({ idx: d.index, id: d.questionId, type: d.questionType, title: plain(d.title), info: plain(d.additionalInformation), required: !!d.required, kind, options });
  }
  const phone = comps.find((c) => c.name === 'Shared::Form::Phonenumberinput');
  return {
    action, token, csrf, captcha, questions,
    address: comps.some((c) => c.name === 'Shared::Form::Address'),
    phoneRequired: !!(phone && phone.props.required),
    hasCv: comps.some((c) => c.name === 'Shared::Form::Filefield' && /\[cv\]$/.test(c.props.name || '')),
    hasSummary: /name="application_form\[application\]\[summary\]"/.test(html),
  };
}

// MD5 (base64), for Rails' upload checksum. Small and dependency-free so it runs in the extension too.
function md5Base64(bytes) {
  const K = new Int32Array(64), S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0;
  const n = bytes.length, total = (((n + 8) >>> 6) + 1) << 6, buf = new Uint8Array(total);
  buf.set(bytes); buf[n] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, (n * 8) >>> 0, true); dv.setUint32(total - 4, Math.floor(n / 2 ** 29), true);
  let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
  const rol = (x, c) => (x << c) | (x >>> (32 - c));
  for (let off = 0; off < total; off += 64) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; } else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; } else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D; D = C; C = B;
      B = (B + rol((A + F + K[i] + dv.getInt32(off + g * 4, true)) | 0, S[(i >> 4) * 4 + (i % 4)])) | 0;
      A = tmp;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = new Uint8Array(16), ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((v, i) => ov.setInt32(i * 4, v, true));
  let s = ''; for (const b of out) s += String.fromCharCode(b);
  return typeof btoa === 'function' ? btoa(s) : Buffer.from(out).toString('base64');
}

function jar() {
  const c = new Map();
  return {
    take(res) {
      const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const s of raw) { const [kv] = s.split(';'); const i = kv.indexOf('='); if (i > 0) c.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim()); }
    },
    header() { return [...c].map(([k, v]) => `${k}=${v}`).join('; '); },
  };
}

const UK_POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/i;

async function submitPinpoint({ url, applicant = {}, cvPath, coverLetter, dryRun, ask, answerFn }) {
  const formUrl = (() => { try { return formUrlFor(url); } catch (_) { return null; } })();
  if (!formUrl) return { ok: false, reason: 'unparseable_pinpoint_url' };
  const origin = new URL(formUrl).origin;
  const cj = jar();
  const inNode = typeof process !== 'undefined' && !!(process.versions && process.versions.node);
  const req = (u, o = {}) => {
    const h = { ...(o.headers || {}) };
    if (inNode) { h['User-Agent'] = UA; const ck = cj.header(); if (ck) h.Cookie = ck; }
    return fetch(u, { credentials: 'include', ...o, headers: h }).then((r) => { cj.take(r); return r; });
  };

  // 1. The form.
  let html;
  try {
    const r = await req(formUrl, { headers: { Accept: 'text/html' } });
    if (r.status === 404 || r.status === 410) return { ok: false, reason: 'closed', status: r.status };
    if (!r.ok) return { ok: false, reason: 'form_unavailable', status: r.status };
    html = await r.text();
  } catch (e) { return { ok: false, reason: 'network', detail: e.message }; }
  const form = parseForm(html);
  if (!form || !form.action) return { ok: false, reason: /postings/.test(html) ? 'closed' : 'no_form' };
  if (form.captcha) return { ok: false, reason: 'captcha' };

  // 2. Questions, before anything is uploaded or sent.
  const media = form.questions.filter((q) => q.required && q.kind === 'file');
  if (media.length) return { ok: false, reason: 'needs_media', questions: media.map((q) => q.title) };
  const answers = [], open = [];
  for (const q of form.questions) {
    if (q.kind === 'file' || q.kind === 'other') { if (q.required) open.push(q.title); continue; }
    const asked = { id: q.idx, kind: q.kind, body: [q.title, q.info].filter(Boolean).join('. '), open_question_options: q.options.map((o) => ({ id: o.id, body: o.text })) };
    let a = answerFn ? answerFn(asked, applicant) : { unknown: true };
    // A Yes/No drop-down is a yes/no question: answer it the same way, then pick the option.
    const yn = q.kind === 'single_choice' && q.options.length >= 2 && q.options.length <= 3 && q.options.every((o) => /^(yes|no|n\/a|prefer not to say)$/i.test(o.text.trim()));
    if (yn && a.unknown && answerFn) {
      const b = answerFn({ ...asked, kind: 'boolean' }, applicant);
      if (!b.unknown && b.answer != null) { const want = b.answer === true ? /^yes$/i : /^no$/i; const o = q.options.find((x) => want.test(x.text.trim())); if (o) a = { answer: o.text }; }
    }
    // "How did you hear about this role?": found online.
    if (a.unknown && /how did you (hear|find)|where did you (see|hear|find)/i.test(q.title)) {
      if (q.kind === 'single_choice') { const o = q.options.find((x) => /job board|jobs? (site|website)|online|internet|company website|careers? (site|page)|other/i.test(x.text)); if (o) a = { answer: o.text }; }
      else if (q.kind === 'string' || q.kind === 'text') a = { answer: 'Online job search' };
    }
    // Diversity drop-downs (and optional ones): "Prefer not to say" when offered, else left blank.
    const diversity = /ethnic|religio|belief|gender|sexual|disab|marital|age (group|bracket|range)|pronoun|nationality|race\b/i.test(q.title);
    if (a.unknown && (!q.required || diversity) && q.kind === 'single_choice') {
      const pns = q.options.find((o) => /prefer not|rather not|do not wish|decline/i.test(o.text));
      a = pns ? { answer: pns.text } : a;
    }
    if (a.unknown && typeof ask === 'function' && q.kind !== 'date' && q.required) {
      try { const v = await ask({ ...asked, unknown: true, options: q.options.map((o) => ({ id: o.id, text: o.text })) }); if (v != null && v !== '') a = { answer: v }; } catch (_) {}
    }
    if (a.unknown || a.answer == null || a.answer === '') { if (q.required) open.push(q.title); continue; }
    if (q.kind === 'single_choice' && !q.options.some((o) => o.text.toLowerCase() === String(a.answer).toLowerCase())) { if (q.required) open.push(q.title); continue; }
    answers.push({ q, v: a.answer });
  }
  // Address forms need a real street, town and postcode: never made up.
  const where = [applicant.address, applicant.location].filter(Boolean).join(', ');
  const postcode = applicant.postcode || ((where.match(UK_POSTCODE) || [])[1] || '').toUpperCase();
  const town = String(applicant.town || applicant.location || '').split(',')[0].trim();
  if (form.address && (!applicant.address || !postcode || !town)) open.push('Your home address and postcode');
  if (form.phoneRequired && !applicant.phone) open.push('Your phone number');
  if (open.length) return { ok: false, reason: 'needs_you', questions: open };

  if (!applicant.firstName || !applicant.lastName || !applicant.email) return { ok: false, reason: 'missing_name_or_email' };
  if (form.hasCv && !(cvPath && fs.existsSync(cvPath)) && !dryRun) return { ok: false, reason: 'no_cv' };
  if (dryRun) return { ok: true, dryRun: true, endpoint: origin + form.action, questions: answers.map((x) => ({ q: x.q.title, kind: x.q.kind, a: x.v })) };

  // 3. The CV, through Rails' standard upload: register it, then PUT the file where it says.
  let signedId = '';
  if (form.hasCv) {
    try {
      const raw = fs.readFileSync(cvPath);
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      const filename = path.basename(cvPath);
      const type = /\.docx$/i.test(filename) ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : /\.doc$/i.test(filename) ? 'application/msword' : 'application/pdf';
      const reg = await req(`${origin}/rails/active_storage/direct_uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': form.csrf },
        body: JSON.stringify({ blob: { filename, content_type: type, byte_size: bytes.length, checksum: md5Base64(bytes) } }) });
      if (!reg.ok) return { ok: false, reason: 'cv_upload_failed', status: reg.status };
      const blob = await reg.json();
      const put = await fetch(blob.direct_upload.url, { method: 'PUT', headers: blob.direct_upload.headers || {}, body: bytes });
      if (!put.ok) return { ok: false, reason: 'cv_upload_failed', status: put.status };
      signedId = blob.signed_id;
    } catch (e) { return { ok: false, reason: 'cv_upload_failed', detail: e.message }; }
  }

  // 4. The application, with the same fields the page sends.
  const fd = new FormData();
  const P = 'application_form[application]';
  fd.append('authenticity_token', form.token);
  fd.append('application_form[linkedin_url]', '');
  fd.append(`${P}[uuid]`, '');
  fd.append(`${P}[first_name]`, applicant.firstName);
  fd.append(`${P}[last_name]`, applicant.lastName);
  fd.append(`${P}[email]`, applicant.email);
  fd.append(`${P}[phone]`, applicant.phone || '');
  fd.append(`${P}[phone_iso2]`, applicant.country === 'United States' ? 'US' : applicant.country === 'Canada' ? 'CA' : 'GB');
  if (form.address) {
    fd.append(`${P}[country]`, applicant.country === 'United States' ? 'US' : applicant.country === 'Canada' ? 'CA' : 'GB');
    fd.append(`${P}[address1]`, applicant.address.split(',')[0].trim());
    fd.append(`${P}[address2]`, '');
    fd.append(`${P}[town]`, town);
    fd.append(`${P}[postcode]`, postcode);
  }
  if (form.hasCv) fd.append(`${P}[cv]`, signedId);
  if (form.hasSummary) fd.append(`${P}[summary]`, coverLetter || '');
  for (const q of form.questions) {
    const base = `${P}[answers_attributes][${q.idx}]`;
    const got = answers.find((x) => x.q === q);
    if (got) {
      const v = got.v;
      if (q.kind === 'boolean') fd.append(`${base}[boolean_answer]`, v === true || /^(yes|true|1)$/i.test(String(v)) ? 'true' : 'false');
      else if (q.kind === 'number') fd.append(`${base}[number_answer]`, String(parseFloat(String(v)) || 0));
      else if (q.kind === 'date') { const d = new Date(v); fd.append(`${base}[date_answer(3i)]`, String(d.getDate())); fd.append(`${base}[date_answer(2i)]`, String(d.getMonth() + 1)); fd.append(`${base}[date_answer(1i)]`, String(d.getFullYear())); }
      else if (q.kind === 'single_choice') fd.append(`${base}[answer_options_attributes][0][text]`, q.options.find((o) => o.text.toLowerCase() === String(v).toLowerCase()).text);
      else fd.append(`${base}[text_answer]`, String(v));
    }
    fd.append(`${base}[title]`, q.title);
    fd.append(`${base}[additional_information]`, q.info);
    fd.append(`${base}[question_type]`, q.type);
    fd.append(`${base}[question_id]`, String(q.id));
  }
  fd.append('application[process_information]', '0');
  fd.append('application[process_information]', '1');
  try {
    const r = await req(origin + form.action, { method: 'POST', body: fd, redirect: 'manual', headers: { Accept: 'text/html,application/xhtml+xml' } });
    const loc = r.headers.get('location') || '';
    if (r.status >= 300 && r.status < 400 && /\/applications\/(thanks|success|complete)|\/thank/i.test(loc)) return { ok: true, submitted: true, status: r.status };
    const out = await r.text().catch(() => '');
    // An extension fetch follows redirects itself: the thank-you page is the answer then.
    if ((r.type === 'opaqueredirect' || r.ok) && /thank you|thanks for (your )?appl|application (has been )?(received|submitted|sent)/i.test(plain(out)) && !/id="application-form"/.test(out)) return { ok: true, submitted: true, status: r.status };
    if (r.type === 'opaqueredirect') return { ok: false, reason: 'unconfirmed', status: 0 };
    const errs = [...out.matchAll(/class="[^"]*(?:invalid-feedback|error|text-danger)[^"]*"[^>]*>([\s\S]{0,200}?)</g)].map((m) => plain(m[1])).filter(Boolean).join(' | ');
    return { ok: false, reason: errs ? 'rejected' : 'unconfirmed', status: r.status, detail: (errs || loc || plain(out).slice(0, 200)).slice(0, 300) };
  } catch (e) { return { ok: false, reason: 'network', detail: e.message }; }
}

module.exports = { submitPinpoint, parseForm, formUrlFor, md5Base64 };
