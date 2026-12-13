/**
 * aptrack_http.js
 * aptrack.co (JobAdder's application page for UK recruitment agencies) over plain HTTP, no browser.
 * The page is one flat HTML form with no captcha, no account and no token:
 *   GET  https://www.aptrack.co/uap/<id>/        -> advert + form (hidden queryData)
 *   POST https://www.aptrack.co/uap/<id>/apply   -> firstName, lastName, email, phone, cv, message
 * The form is read fresh each time: a captcha, a password box or a field we don't know about means
 * it is not sent here (reason 'captcha' / 'needs_you'). It only counts as sent when the reply page
 * no longer shows the form AND says thank you; anything else is 'unconfirmed', never retried.
 * Same result shape as submitRecruitee ({ ok, submitted } / { ok:false, reason }).
 */
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const KNOWN = new Set(['queryData', 'firstName', 'lastName', 'email', 'phone', 'cv', 'message']);
const REQUIRED = ['firstName', 'lastName', 'email', 'phone', 'cv'];
const THANKS = /thank you|thanks for|application (has been |was )?(received|submitted|sent)|successfully (applied|submitted)|we have received/i;

function pageUrlFor(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)aptrack\.co$/i.test(u.hostname) || u.protocol !== 'https:') return null;
    const m = u.pathname.match(/^\/uap\/([A-Za-z0-9_-]{6,})\/?/);
    return m ? `https://${u.hostname}/uap/${m[1]}/` : null;
  } catch (_) { return null; }
}

const decode = (s) => String(s || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&pound;/g, '£').replace(/&amp;/g, '&');

// The application form: its action, hidden values, and every field name on it.
function parseForm(html) {
  const m = String(html || '').match(/<form\b[^>]*\baction="([^"]*)"[^>]*>([\s\S]*?)<\/form>/i);
  if (!m) return null;
  const body = m[2];
  const hidden = {};
  for (const h of body.matchAll(/<input\b[^>]*type="hidden"[^>]*>/gi)) {
    const n = (h[0].match(/\bname="([^"]+)"/) || [])[1];
    if (n) hidden[n] = decode((h[0].match(/\bvalue="([^"]*)"/) || [])[1] || '');
  }
  const names = new Set();
  for (const f of body.matchAll(/<(input|textarea|select)\b[^>]*>/gi)) {
    if (/type="(submit|button|hidden)"/i.test(f[0])) continue;
    const n = (f[0].match(/\bname="([^"]+)"/) || [])[1];
    if (n) names.add(n);
  }
  const captcha = /g-recaptcha|h-captcha|hcaptcha|cf-turnstile|recaptcha\/api/i.test(html);
  const password = /type="password"/i.test(body);
  return { action: decode(m[1]), hidden, names: [...names], captcha, password };
}

// Agency and title from the advert page (for the per-agency limit and the proof).
function advertInfo(html) {
  const text = decode(String(html || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const title = decode(((String(html).match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return { title, text: text.slice(0, 8000) };
}

async function submitAptrack({ url, applicant = {}, cvPath, coverLetter, dryRun }) {
  const page = pageUrlFor(url);
  if (!page) return { ok: false, reason: 'unparseable_aptrack_url' };
  const inNode = typeof process !== 'undefined' && !!(process.versions && process.versions.node);
  const headers = (h = {}) => (inNode ? { 'User-Agent': UA, ...h } : h);

  let html;
  try {
    const r = await fetch(page, { headers: headers({ Accept: 'text/html' }), redirect: 'follow' });
    if (r.status === 404 || r.status === 410) return { ok: false, reason: 'closed', status: r.status };
    if (!r.ok) return { ok: false, reason: 'form_unavailable', status: r.status };
    html = await r.text();
  } catch (e) { return { ok: false, reason: 'network', detail: e.message }; }
  const form = parseForm(html);
  if (!form) return { ok: false, reason: /no longer|has (been )?(closed|filled|expired)|not found/i.test(html) ? 'closed' : 'no_form' };
  if (form.captcha) return { ok: false, reason: 'captcha' };
  if (form.password) return { ok: false, reason: 'needs_account' };
  // A field we don't fill (a new question the agency added): never guess, hand it over.
  const extra = form.names.filter((n) => !KNOWN.has(n));
  if (extra.length) return { ok: false, reason: 'needs_you', questions: extra };
  if (!REQUIRED.every((n) => n === 'cv' ? form.names.includes('cv') : form.names.includes(n))) return { ok: false, reason: 'no_form' };

  const first = String(applicant.firstName || '').trim(), last = String(applicant.lastName || '').trim();
  const email = String(applicant.email || '').trim(), phone = String(applicant.phone || '').trim();
  if (!first || !last || !email) return { ok: false, reason: 'missing_name_or_email' };
  if (!phone) return { ok: false, reason: 'needs_you', questions: ['Phone number'] };
  const endpoint = new URL(form.action || 'apply', page).href;
  if (!/^https:\/\/([a-z0-9-]+\.)*aptrack\.co\//i.test(endpoint)) return { ok: false, reason: 'no_form' };
  const info = advertInfo(html);
  if (dryRun) return { ok: true, dryRun: true, endpoint, title: info.title };

  if (!cvPath || !fs.existsSync(cvPath)) return { ok: false, reason: 'no_cv' };
  const fd = new FormData();
  for (const [k, v] of Object.entries(form.hidden)) fd.append(k, v);
  fd.append('firstName', first);
  fd.append('lastName', last);
  fd.append('email', email);
  fd.append('phone', phone);
  const buf = fs.readFileSync(cvPath);
  const type = /\.docx$/i.test(cvPath) ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : /\.doc$/i.test(cvPath) ? 'application/msword' : 'application/pdf';
  fd.append('cv', new Blob([buf], { type }), path.basename(cvPath));
  fd.append('message', String(coverLetter || ''));

  try {
    const res = await fetch(endpoint, { method: 'POST', body: fd, redirect: 'follow', headers: headers({ Accept: 'text/html', Referer: page, Origin: new URL(page).origin }) });
    const reply = await res.text().catch(() => '');
    if (!res.ok) return { ok: false, reason: 'rejected', status: res.status };
    const formGone = !/<form\b[^>]*action="apply"/i.test(reply);
    const said = advertInfo(reply).text;
    if (formGone && THANKS.test(said)) return { ok: true, submitted: true, status: res.status, confirmation: (said.match(new RegExp(`[^.]{0,80}(${THANKS.source})[^.]{0,80}`, 'i')) || [''])[0].trim().slice(0, 200) };
    // Still showing the form: the agency's checks refused something (nothing new was created).
    if (!formGone) return { ok: false, reason: 'rejected', status: res.status, detail: said.slice(0, 160) };
    return { ok: false, reason: 'unconfirmed', status: res.status, detail: said.slice(0, 160) };
  } catch (e) {
    return { ok: false, reason: 'network', detail: e.message };
  }
}

module.exports = { submitAptrack, parseForm, pageUrlFor, advertInfo };
