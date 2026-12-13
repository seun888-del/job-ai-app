const PDFDocument = require('pdfkit');
const fs   = require('fs');
const path = require('path');

const FONT      = 'Helvetica';
const FONT_BOLD = 'Helvetica-Bold';
const FONT_ITAL = 'Helvetica-Oblique';

const BLUE  = '#1F5C9E';
const BLACK = '#1A1A1A';
const GRAY  = '#555555';
const RULE  = '#CCCCCC';

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const DATE_RE = new RegExp(`(${MONTHS})\\s+\\d{4}`, 'i');

// Known letter-spaced heading → normal text
const HEADING_MAP = {
  'PROFESSIONALPROFILE':          'PROFESSIONAL PROFILE',
  'WORKEXPERIENCE':               'WORK EXPERIENCE',
  'KEYPROJECTS':                  'KEY PROJECTS',
  'TECHNICALSKILLS':              'TECHNICAL SKILLS',
  'KEYSKILLS':                    'KEY SKILLS',
  'SKILLS':                       'SKILLS',
  'EDUCATIONANDCERTIFICATIONS':   'EDUCATION AND CERTIFICATIONS',
  'EDUCATIONCERTIFICATIONS':      'EDUCATION & CERTIFICATIONS',
  'EDUCATION':                    'EDUCATION',
  'CERTIFICATIONS':               'CERTIFICATIONS',
  'EXPERIENCE':                   'EXPERIENCE',
  'SUMMARY':                      'SUMMARY',
  'PROFILE':                      'PROFILE',
  'ACHIEVEMENTS':                 'ACHIEVEMENTS',
  'ADDITIONALSKILLSCOMPETENCIES': 'ADDITIONAL KEYWORDS',
};

// Detect "P R O F E S S I O N A L  P R O F I L E" style (every token is a single uppercase letter)
function deLetterSpace(line) {
  const parts = line.trim().split(/\s+/);
  if (parts.length >= 4 && parts.every(p => /^[A-Z]$/.test(p))) {
    const collapsed = parts.join('');
    return HEADING_MAP[collapsed] || collapsed;
  }
  return null;
}

// Pre-process raw lines:
//  - collapse letter-spaced headings
//  - join "Title | Company\nDate" into a single job-entry line
function preprocessLines(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const raw     = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) { out.push(''); continue; }

    // Fix letter-spaced heading
    const fixed = deLetterSpace(trimmed);
    if (fixed) { out.push(fixed); continue; }

    // Join job entry + standalone date on the next line
    if (trimmed.includes(' | ') && !DATE_RE.test(trimmed) && i + 1 < lines.length) {
      const next = lines[i + 1].trim();
      if (next && DATE_RE.test(next) && !next.includes(' | ')) {
        out.push(trimmed + '  ' + next);
        i++;
        continue;
      }
    }

    // Skip short lines that are a duplicate prefix of the next non-empty line
    // (PDF extraction artifact: "Detail-oriented" appearing before "Detail-oriented professional...")
    const nextNonEmpty = lines.slice(i + 1).find(l => l.trim().length > 0)?.trim() || '';
    if (trimmed.length < 60 && nextNonEmpty.toLowerCase().startsWith(trimmed.toLowerCase() + ' ')) {
      continue;
    }

    // Join continuation lines onto the previous line when:
    // (a) starts with lowercase/digit — mid-sentence wrap, OR
    // (b) previous bullet line doesn't end with sentence-ending punctuation, OR
    // (c) previous paragraph line ends with comma, OR
    // (d) previous paragraph line ends with a preposition/conjunction, OR
    // (e) previous paragraph line ends without sentence-ending punctuation and is not a
    //     complete skill line — catches "...Zuora\nCommerce Tools..." from AI-tailored text
    if (out.length > 0) {
      const prev     = out[out.length - 1];
      const prevTrim = prev ? prev.trim() : '';
      if (prevTrim.length > 0) {
        const isLowerCont    = /^[a-z\d]/.test(trimmed);
        const prevIsBullet   = /^[•\-–]\s/.test(prevTrim);
        const prevUnfinished = prevIsBullet && !/[.!?:)]$/.test(prevTrim);
        const isNotNewBullet = !/^[•\-–]\s/.test(trimmed);
        const isNotHeading   = !(/^[A-Z\s&\/()-]+$/.test(trimmed) && trimmed.length < 65 && trimmed.replace(/[^A-Z]/g,'').length >= 3);
        const isNotJobEntry  = !trimmed.includes(' | ');
        // Skill lines have "Category: content" format — exclude these from para-joining
        const isNotSkillLine = !/^[A-Z][A-Za-z0-9 ,&\/()-]{2,40}:\s+/.test(trimmed);
        const prevIsSkillLine = /^[A-Z][A-Za-z0-9 ,&\/()-]{2,40}:\s+/.test(prevTrim);
        const prevIsJobEntry  = prevTrim.includes(' | ') && DATE_RE.test(prevTrim);
        const prevIsParaLine = !prevIsBullet && !prevIsSkillLine && !prevIsJobEntry && !/^[A-Z\s&\/()-]+$/.test(prevTrim) && prevTrim.length > 10;
        // Ends with comma
        const prevParaEndsComma = prevIsParaLine && prevTrim.endsWith(',');
        // Ends with preposition/conjunction/article
        const WRAP_ENDINGS = /\b(over|by|with|at|for|and|or|but|to|of|in|from|through|across|into|including|as|via|than|that|a|an|the|their|its|our|your|his|her|this|these|those|both|each|all|any|some)\s*$/i;
        const prevParaWraps = prevIsParaLine && prevTrim.length > 15 && WRAP_ENDINGS.test(prevTrim);
        // Ends without sentence-ending punctuation (catches "...Zuora\nCommerce Tools...")
        const prevParaUnfinished = prevIsParaLine && prevTrim.length > 15 && !/[.!?:)]$/.test(prevTrim);

        if (isLowerCont ||
            (prevUnfinished && isNotNewBullet && isNotHeading && isNotJobEntry) ||
            ((prevParaEndsComma || prevParaWraps) && isNotNewBullet && isNotHeading && isNotJobEntry) ||
            (prevParaUnfinished && isNotNewBullet && isNotHeading && isNotJobEntry && isNotSkillLine)) {
          out[out.length - 1] = prev.trimEnd() + ' ' + trimmed;
          continue;
        }
      }
    }

    out.push(trimmed);
  }
  return out;
}

// File properties a recruiter or ATS sees: the candidate's name, like a CV they saved
// themselves, instead of the PDF library's name.
function setCvInfo(doc, name) {
  // Name only: stop at contact details (email, phone, link, "|") that share the line.
  const n = String(name || '').split(/\s*[|•,]\s*|\s+(?=\S*@|\+?\d|https?:|www\.|linkedin)/i)[0]
    .replace(/\s+/g, ' ').trim().slice(0, 60);
  doc.info.Producer = '';
  doc.info.Creator = '';
  if (n) { doc.info.Title = `${n} CV`; doc.info.Author = n; }
}

function drawRule(doc, left, right) {
  const y = doc.y;
  doc.moveTo(left, y).lineTo(right, y).lineWidth(0.5).stroke(RULE);
}

function writePDF(cvText, outputPath, options = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size:    'A4',
      margins: { top: 48, bottom: 45, left: 55, right: 55 },
    });

    const stream = fs.createWriteStream(outputPath);
    stream.on('error', reject);
    stream.on('finish', () => resolve(outputPath));
    doc.pipe(stream);

    const L = doc.page.margins.left;
    const W = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // Strip PDF extraction artifacts like "1 Required", "2 Required" — these appear
    // as form validation labels. The number and "Required" may be split across lines.
    // Also update email address in case the source PDF has the old address.
    const cleanedText = cvText
      .replace(/femimerit\.tech@gmail\.com/g, 'merritfemi@gmail.com')
      .replace(/[,\s]*\b\d+\s+[Rr]equired\b[,\s]*/g, ', ')
      .replace(/,\s*,/g, ',')       // collapse any double-commas left behind
      .replace(/,\s*$/gm, '')       // remove trailing commas at end of lines
      .replace(/^\s*,\s*/gm, '')    // remove leading commas at start of lines
      .replace(/\s*References available on request\.?\s*/gi, '');  // boilerplate — remove
    const rawLines    = cleanedText.split('\n').map(l => l.trimEnd());
    const lines       = preprocessLines(rawLines);

    // ── Identify header block ──────────────────────────────────────────────
    const nonEmpty   = lines.filter(l => l.trim().length > 0);
    // Use override name if provided (avoids letter-spacing collapse artifacts like "FEMIMERIT")
    const rawNameLine = nonEmpty[0] ? nonEmpty[0].trim() : '';
    const nameLine   = options.overrideName || rawNameLine;
    const subLine    = nonEmpty[1] ? nonEmpty[1].trim() : '';
    setCvInfo(doc, nameLine);

    // Find contact line and trim any profile text that bled in during PDF extraction.
    // E.g. "London | 07359... | email@... | linkedin.com/in/x Results-driven IT..." → strip after URL end.
    const rawContact = nonEmpty.slice(0, 6).find(l =>
      l.includes('@') || /\d{6,}/.test(l)
    ) || '';
    const contactLine = rawContact
      .split(/\s*\|\s*/)
      .map(p => p.replace(/((?:https?:\/\/)?(?:www\.)?[\w-]+\.(?:com|uk|org|net|io)\/\S*)\s+.*/, '$1').trim())
      .filter(p => p.length > 0 && p.length < 80)
      .slice(0, 5)
      .join(' | ');

    const headerSet  = new Set([rawNameLine, subLine, rawContact].filter(Boolean));

    // ── Render header ──────────────────────────────────────────────────────
    doc.font(FONT_BOLD).fontSize(22).fillColor(BLACK)
       .text(nameLine, { align: 'center' });
    doc.moveDown(0.1);

    if (subLine && subLine !== nameLine) {
      doc.font(FONT_BOLD).fontSize(11).fillColor(BLUE)
         .text(subLine, { align: 'center' });
      doc.moveDown(0.1);
    }

    if (contactLine) {
      doc.font(FONT).fontSize(9.5).fillColor(GRAY)
         .text(contactLine, { align: 'center' });
    }

    doc.moveDown(0.35);
    drawRule(doc, L, L + W);
    doc.moveDown(0.45);

    // ── Render body ────────────────────────────────────────────────────────
    let pastHeader    = false;
    let currentSection = '';  // track which section we're in

    for (const line of lines) {
      const trimmed = line.trim();

      if (!trimmed) {
        if (pastHeader) doc.moveDown(0.2);
        continue;
      }

      if (!pastHeader && headerSet.has(trimmed)) {
        if (trimmed === contactLine || (!contactLine && headerSet.size <= 2)) pastHeader = true;
        continue;
      }
      pastHeader = true;

      // ── Section heading ──────────────────────────────────────────────────
      const isHeading =
        trimmed === trimmed.toUpperCase() &&
        trimmed.replace(/[^A-Z]/g, '').length >= 4 &&
        trimmed.length >= 4 &&
        trimmed.length < 65 &&
        !/^\d/.test(trimmed) &&
        !trimmed.includes('@') &&
        !/[a-z]/.test(trimmed) &&
        trimmed.split(/\s+/).every(w => w.length >= 2);  // no single-char tokens — filters "IENCE" etc.

      // ── Job entry: "Title | Company  Date" (not in Education section) ────
      const pipeIdx     = trimmed.indexOf(' | ');
      const hasDate     = DATE_RE.test(trimmed.slice(Math.max(0, pipeIdx)));
      const inEducation = currentSection.includes('EDUCATION') || currentSection.includes('CERTIF');
      const isJobEntry  = pipeIdx > 0 && hasDate && !inEducation;

      // ── Education entry: line in Education section that has a pipe ────────
      const isEduEntry = inEducation && pipeIdx > 0;

      // ── Bullet ──────────────────────────────────────────────────────────
      const isBullet = /^[•\-–]\s/.test(trimmed);

      // ── Skill line: "Category: content text" ───────────────────────────
      // Only match if not a heading and starts with a capitalised word before colon
      const skillMatch = !isHeading && !isJobEntry && !isEduEntry && !isBullet &&
        trimmed.match(/^([A-Z][A-Za-z0-9 ,&\/()-]{2,40}):\s+(.{5,})$/);

      // Skip "Additional Skills & Competencies" skill lines — these are keyword dumps
      // from the original CV that look unprofessional appended at the bottom
      if (skillMatch && /^additional\s+skills/i.test(skillMatch[1])) continue;

      if (isHeading) {
        // Map jammed headings (e.g. "WORKEXPERIENCE" → "WORK EXPERIENCE") for display
        const displayHeading = HEADING_MAP[trimmed.replace(/\s/g, '')] || trimmed;
        currentSection = displayHeading;
        doc.moveDown(0.6);
        doc.font(FONT_BOLD).fontSize(10.5).fillColor(BLUE).text(displayHeading);
        doc.moveDown(0.08);
        drawRule(doc, L, L + W);
        doc.moveDown(0.4);

      } else if (isJobEntry) {
        const afterPipe = trimmed.slice(pipeIdx + 3);
        const jobTitle  = trimmed.slice(0, pipeIdx).trim();
        const dateMatch = DATE_RE.exec(afterPipe);
        let company = afterPipe.trim();
        let dateStr = '';
        if (dateMatch) {
          company = afterPipe.slice(0, dateMatch.index).trim();
          dateStr = afterPipe.slice(dateMatch.index).trim();
        }

        doc.moveDown(0.3);
        // Bold black title + pipe
        doc.font(FONT_BOLD).fontSize(10).fillColor(BLACK)
           .text(jobTitle + ' | ', { continued: true });
        // Bold blue company
        doc.font(FONT_BOLD).fontSize(10).fillColor(BLUE)
           .text(company + (dateStr ? '  ' : ''), { continued: !!dateStr });
        // Italic gray date
        if (dateStr) {
          doc.font(FONT_ITAL).fontSize(10).fillColor(GRAY).text(dateStr);
        }
        doc.moveDown(0.25);

      } else if (isEduEntry) {
        // "Degree/Cert | Institution  Date" or "Degree/Cert | Institution"
        const afterPipe = trimmed.slice(pipeIdx + 3);
        const degreeTitle = trimmed.slice(0, pipeIdx).trim();
        const dateMatch = DATE_RE.exec(afterPipe);
        let institution = afterPipe.trim();
        let dateStr = '';
        if (dateMatch) {
          institution = afterPipe.slice(0, dateMatch.index).trim();
          dateStr = afterPipe.slice(dateMatch.index).trim();
        }
        doc.moveDown(0.2);
        doc.font(FONT_BOLD).fontSize(9.5).fillColor(BLACK)
           .text(degreeTitle + (institution ? ' | ' : ''), { continued: !!institution });
        if (institution) {
          doc.font(FONT).fontSize(9.5).fillColor(BLUE)
             .text(institution + (dateStr ? '  ' : ''), { continued: !!dateStr });
        }
        if (dateStr) {
          doc.font(FONT_ITAL).fontSize(9.5).fillColor(GRAY).text(dateStr);
        }

      } else if (isBullet) {
        const text  = trimmed.replace(/^[•\-–]\s*/, '');
        const textW = W - 18;
        // If this bullet won't fit on the remaining page, start a new page first
        // so the bullet and its text always start on the same page
        const textH = doc.heightOfString(text, { width: textW, lineGap: 2 });
        const spaceLeft = doc.page.height - doc.page.margins.bottom - doc.y;
        if (textH > spaceLeft) doc.addPage();
        const bulletX = L + 8;
        const textX   = L + 18;
        // Draw bullet symbol manually then place text so indentation is consistent
        doc.font(FONT).fontSize(9.5).fillColor(GRAY)
           .text('•', bulletX, doc.y, { width: 10, lineGap: 2 });
        const lineH = doc.currentLineHeight(true);
        doc.font(FONT).fontSize(9.5).fillColor(GRAY)
           .text(text, textX, doc.y - lineH, { width: textW, lineGap: 2 });
        doc.x = L;
        doc.moveDown(0.06);

      } else if (skillMatch) {
        // continued: true puts bold label and normal value on same line;
        // pdfkit 0.18 wraps continuation lines back to the left margin correctly
        doc.font(FONT_BOLD).fontSize(9.5).fillColor(BLACK)
           .text(skillMatch[1] + ': ', { continued: true });
        doc.font(FONT).fontSize(9.5).fillColor(GRAY)
           .text(skillMatch[2], { lineGap: 1.5 });
        doc.x = L;  // defensive reset for older pdfkit behaviour

      } else {
        doc.font(FONT).fontSize(9.5).fillColor(GRAY)
           .text(trimmed, { lineGap: 1.5 });
      }
    }

    doc.end();
  });
}

// ── Structured renderer ─────────────────────────────────────────────────────
// Renders a parsed CV object (see cv_parser.js) into the fixed reference layout.
// Layout is driven entirely from named fields, so text can never bleed between
// sections. This is the path used for every tailored CV.
// Markdown the model sometimes leaves in ("**Active Directory**", "__SLA__", a leading "# ")
// prints literally and marks the CV as machine-written: strip it from every string.
const stripMarkdown = (v) => typeof v === 'string'
  ? v.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/\*\*|__/g, '').replace(/^#{1,6}\s+/gm, '')
  : Array.isArray(v) ? v.map(stripMarkdown)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stripMarkdown(x)]))
  : v;

const INK  = '#1A1A1A';
const SOFT = '#333333';
const BAND = '#DDDDDD';

// Tailored CV fonts (OFL, in ./fonts). Falls back to Helvetica if a file is missing.
// The extension hands the font bytes in as globalThis.__jobaiCvFonts (it has no disk).
const FONT_DIR = typeof __dirname === 'string' && __dirname ? path.join(__dirname, 'fonts') : '';
function cvFontData(file) {
  const given = globalThis.__jobaiCvFonts && globalThis.__jobaiCvFonts[file];
  if (given) return given;
  if (!FONT_DIR) return null;
  const p = path.join(FONT_DIR, file);
  return fs.existsSync(p) ? fs.readFileSync(p) : null;
}
const CV_FONTS = {
  name: ['Montserrat-Light.ttf', FONT],
  head: ['Montserrat-Bold.ttf', FONT_BOLD],
  body: ['Lora-Regular.ttf', FONT],
  sans: ['DMSans-Regular.ttf', FONT],
  sansBold: ['DMSans-Bold.ttf', FONT_BOLD],
  sansItal: ['DMSans-Italic.ttf', FONT_ITAL],
};
function registerCvFonts(doc) {
  const f = {};
  for (const [key, [file, fallback]] of Object.entries(CV_FONTS)) {
    try { const data = cvFontData(file); if (data) { doc.registerFont('cv-' + key, data); f[key] = 'cv-' + key; continue; } } catch (_) {}
    f[key] = fallback;
  }
  return f;
}

// "Lead phrase: the rest" bullets show the lead phrase in bold, like the template.
function leadSplit(text) {
  const m = String(text || '').match(/^([^:]{3,70}?):\s+(.+)$/);
  if (!m || /\d$/.test(m[1]) || /https?$/i.test(m[1])) return null;
  return [m[1] + ': ', m[2]];
}

// Under the name: the target role, plus up to two of the CV's own skill areas.
const GENERIC_LABEL = /\b(skills?|tools?|software|systems?|other|additional|general|technical|languages?|personal|soft|key|core|it|keywords?|competenc\w*)\b/i;
function taglineParts(cv) {
  const role = String(cv.subtitle || '').trim();
  const parts = role ? [role] : [];
  for (const s of (cv.skills || [])) {
    const label = String((s && s.label) || '').trim();
    if (parts.length >= 3) break;
    if (!label || label.length > 32 || GENERIC_LABEL.test(label)) continue;
    if (parts.some((p) => p.toLowerCase() === label.toLowerCase())) continue;
    parts.push(label);
  }
  return parts;
}

// Education without dates of study ("2018 - 2021", "Sept 2019", "(2020)").
const MON = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?\\s+';
const STUDY_RANGE = new RegExp(`\\(?\\b(?:${MON})?(?:19|20)\\d{2}\\s*(?:[-\\u2013\\u2014]|to)\\s*(?:(?:${MON})?(?:19|20)\\d{2}|present|current|now|ongoing)\\b\\)?`, 'gi');
const STUDY_YEAR = new RegExp(`\\(?\\b(?:(?:expected|graduated|graduating|completed|awarded)\\s+)?(?:${MON})?(?:19|20)\\d{2}\\b\\)?`, 'gi');
function noStudyDates(s) {
  return String(s || '')
    .replace(STUDY_RANGE, '')
    .replace(STUDY_YEAR, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s*([|,])\s*(?=[|,]|$)/g, '')
    .replace(/^\s*[|,\-–]\s*/, '')
    .replace(/\s*[|,\-–]\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function writeStructuredPDF(cv, outputPath, options = {}) {
  cv = stripMarkdown(cv);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size:    options.size || 'A4',
      margins: { top: 40, bottom: 40, left: 46, right: 46 },
    });
    // Page count for callers with a page limit (federal resumes: 2 pages).
    let pages = 1;
    doc.on('pageAdded', () => { pages++; });
    const stream = fs.createWriteStream(outputPath);
    stream.on('error', reject);
    // lastFill: how much of the last page is used (0 to 1), to spot a page with only a few lines on it.
    let lastFill = 0;
    stream.on('finish', () => { if (options.stats) { options.stats.pages = pages; options.stats.lastFill = lastFill; } resolve(outputPath); });
    doc.pipe(stream);

    const L = doc.page.margins.left;
    const W = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    // Layout (Dec 2026): light wide-spaced name over a grey marker band, tagline, contact,
    // then four sections in the order a recruiter reads them: the target role with the
    // profile, Skills + Systems, Relevant Experience, Education.
    const F = registerCvFonts(doc);
    const SIZE = 9.2;
    const GAP = 1.9;

    // Wide letter spacing like the template, still read correctly by ATS: letter spacing in real
    // text makes many PDF readers (pdfminer, used by a lot of ATS) see "R E L E V A N T". So the
    // spaced letters are drawn as shapes, and the plain words sit underneath as transparent text.
    const spaced = (str, x, y, { width, align = 'left', font, size, spacing, color = INK }) => {
      doc.font(font).fontSize(size);
      const fk = doc._font && doc._font.font;
      const chars = [...str];
      const adv = chars.map((c) => doc.widthOfString(c));
      const natural = adv.reduce((a, b) => a + b, 0);
      const cs = chars.length > 1 ? Math.max(0, Math.min(spacing, (width - natural) / (chars.length - 1))) : 0;
      const total = natural + cs * Math.max(0, chars.length - 1);
      const x0 = align === 'center' ? x + (width - total) / 2 : x;
      if (!fk || typeof fk.layout !== 'function' || !fk.unitsPerEm) {
        doc.fillColor(color).text(str, x, y, { width, align, characterSpacing: cs });
        return { x: x0, w: total };
      }
      const scale = size / fk.unitsPerEm;
      const base = y + (doc._font.ascender / 1000) * size;
      let cx = x0;
      chars.forEach((c, i) => {
        const g = c.trim() ? fk.layout(c).glyphs[0] : null;
        if (g && g.path && g.path.commands && g.path.commands.length) {
          doc.save(); doc.translate(cx, base); doc.scale(scale, -scale); doc.path(g.path.toSVG()).fill(color); doc.restore();
        }
        cx += adv[i] + cs;
      });
      doc.save(); doc.fillOpacity(0); doc.fillColor(color).text(str, x0, y, { lineBreak: false }); doc.restore();
      doc.x = L; doc.y = y + doc.currentLineHeight(true);
      return { x: x0, w: total };
    };
    // A round bullet drawn as a shape: the bullet character comes out as "?" in some ATS readers.
    const dot = (cx, cy, r = 1.35, color = INK) => doc.save().circle(cx, cy, r).fill(color).restore();

    const sectionHeading = (label) => {
      ensureSpace(48);
      doc.moveDown(0.85);
      spaced(String(label).toUpperCase(), L, doc.y, { width: W, font: F.head, size: 12, spacing: 3.6 });
      doc.moveDown(0.3);
    };

    // Start a new page if the next block of height `h` won't fit
    function ensureSpace(h) {
      const spaceLeft = doc.page.height - doc.page.margins.bottom - doc.y;
      if (h > spaceLeft) doc.addPage();
    }

    // A bullet made of styled pieces ({t, f}), wrapped as one paragraph.
    const richBullet = (segs) => {
      segs = segs.filter((s) => s.t);
      if (!segs.length) return;
      const indent = 15;
      const textW = W - indent;
      doc.font(F.sans).fontSize(SIZE);
      ensureSpace(doc.heightOfString(segs.map((s) => s.t).join(''), { width: textW, lineGap: GAP }) + 2);
      const y = doc.y;
      doc.font(F.sans).fontSize(SIZE);
      dot(L + 6, y + SIZE * 0.62);
      segs.forEach((s, i) => {
        const o = { continued: i < segs.length - 1, lineGap: GAP };
        doc.font(s.f || F.sans).fontSize(SIZE).fillColor(s.f === F.sansBold ? INK : SOFT);
        if (i === 0) doc.text(s.t, L + indent, y, { ...o, width: textW });
        else doc.text(s.t, o);
      });
      doc.x = L;
      doc.moveDown(0.12);
    };
    const bullet = (text) => {
      const lead = leadSplit(text);
      richBullet(lead ? [{ t: lead[0], f: F.sansBold }, { t: lead[1] }] : [{ t: String(text) }]);
    };

    // ── Header ───────────────────────────────────────────────────────────────
    const name = (options.overrideName || cv.name || '').trim();
    setCvInfo(doc, name);
    if (name) {
      const shown = name.toUpperCase();
      doc.font(F.name).fontSize(25);
      const nameY = doc.y;
      const nameH = doc.currentLineHeight();
      const n = [...shown].length;
      const nat = doc.widthOfString(shown);
      const tw = Math.min(W, nat + Math.max(0, Math.min(8, (W - nat) / Math.max(1, n - 1))) * Math.max(0, n - 1));
      const bandW = Math.min(W, tw + 90);
      // The marker band sits behind the lower half of the letters.
      doc.save().rect(L + (W - bandW) / 2, nameY + nameH * 0.4, bandW, nameH * 0.34).fill(BAND).restore();
      spaced(shown, L, nameY, { width: W, align: 'center', font: F.name, size: 25, spacing: 8 });
      doc.moveDown(0.25);
    }
    const tags = taglineParts(cv);
    if (tags.length) {
      const line = tags.join(' | ');
      doc.font(F.sans).fontSize(8.8).fillColor(SOFT);
      const ty = doc.y, lw = Math.min(W - 24, doc.widthOfString(line, { characterSpacing: 0.6 }));
      doc.text(line, L, ty, { width: W, align: 'center', characterSpacing: 0.6 });
      if (doc.y - ty < doc.currentLineHeight(true) * 1.5) {
        const cy = ty + 8.8 * 0.6;
        dot(L + (W - lw) / 2 - 9, cy, 1.2, SOFT); dot(L + (W + lw) / 2 + 9, cy, 1.2, SOFT);
      }
      doc.moveDown(0.3);
    }
    if (cv.contact) {
      // Each piece placed by hand so the LinkedIn link can be underlined on a centred line.
      const parts = cv.contact.trim().split(/\s*\|\s*/).filter(Boolean);
      const sep = '  |  ';
      const cs = 0.5;
      doc.font(F.sans).fontSize(8.8).fillColor(SOFT);
      const wOf = (t) => doc.widthOfString(t, { characterSpacing: cs });
      const total = parts.reduce((n, p, i) => n + wOf(p) + (i ? wOf(sep) : 0), 0);
      const y = doc.y;
      if (total <= W) {
        let x = L + (W - total) / 2;
        parts.forEach((p, i) => {
          if (i) { doc.text(sep, x, y, { lineBreak: false, characterSpacing: cs }); x += wOf(sep); }
          const link = /linkedin\.com|https?:\/\/|www\./i.test(p);
          doc.text(p, x, y, { lineBreak: false, characterSpacing: cs });
          // Drawn by hand: the extension's PDF library breaks on underline with embedded fonts.
          if (link) { const uy = y + doc.currentLineHeight() * 0.9; doc.save().moveTo(x, uy).lineTo(x + wOf(p) - cs, uy).lineWidth(0.5).stroke(SOFT).restore(); }
          x += wOf(p);
        });
        doc.x = L; doc.y = y + doc.currentLineHeight(true);
      } else {
        doc.text(parts.join(sep), L, y, { width: W, align: 'center', characterSpacing: cs });
      }
    }

    // ── 1. The target role, with the profile ─────────────────────────────────
    const strengths = (Array.isArray(cv.strengths) ? cv.strengths : []).map((s) => String(s).trim()).filter(Boolean);
    if ((cv.profile && cv.profile.trim()) || strengths.length) {
      sectionHeading(String(cv.subtitle || '').trim() || 'Profile');
      if (cv.profile && cv.profile.trim()) {
        doc.font(F.body).fontSize(9.6).fillColor(SOFT).text(cv.profile.trim(), L, doc.y, { width: W, lineGap: 2.6 });
        if (strengths.length) doc.moveDown(0.4);
      }
      for (const s of strengths) bullet(s);
    }

    // ── 2. Skills + Systems ──────────────────────────────────────────────────
    const skills = (Array.isArray(cv.skills) ? cv.skills : []).filter((s) => s && String(s.items || '').trim());
    if (skills.length) {
      sectionHeading('Skills + Systems');
      for (const s of skills) {
        const label = String(s.label || '').trim();
        const items = String(s.items).trim().replace(/[.;]+$/, '');
        richBullet(label
          ? [{ t: label + ' ' }, { t: '(' + items + ')', f: F.sansItal }]
          : [{ t: items }]);
      }
    }

    // ── 3. Relevant Experience ───────────────────────────────────────────────
    const roles = (Array.isArray(cv.experience) ? cv.experience : []).filter((j) => j && j.title);
    // ── Projects (and extracurricular) ───────────────────────────────────────
    // For someone with little work history this is their evidence, so it goes before
    // Relevant Experience; otherwise it follows it.
    const projects = (Array.isArray(cv.projects) ? cv.projects : []).filter((p) => p && String(p.title || '').trim());
    const projectsFirst = projects.length && (roles.length <= 1 || careerYears(cv) < 2);
    const projectSection = () => {
      if (!projects.length) return;
      sectionHeading(projectsFirst ? 'Relevant Projects' : 'Projects');
      projects.forEach((pr, idx) => {
        doc.font(F.sans).fontSize(SIZE);
        const firstH = pr.bullets && pr.bullets[0] ? doc.heightOfString(String(pr.bullets[0]), { width: W - 15, lineGap: GAP }) : 0;
        ensureSpace(24 + firstH);
        if (idx > 0) doc.moveDown(0.45);
        const line = [String(pr.title).trim(), String(pr.dates || '').trim()].filter(Boolean).join(' | ');
        doc.font(F.sansBold).fontSize(10).fillColor(INK).text(line, L, doc.y, { width: W });
        doc.moveDown(0.25);
        for (const b of (pr.bullets || [])) if (String(b).trim()) bullet(String(b).trim());
      });
    };

    if (projectsFirst) projectSection();
    if (roles.length) {
      sectionHeading('Relevant Experience');
      roles.forEach((job, idx) => {
        doc.font(F.sans).fontSize(SIZE);
        const firstBulletH = job.bullets && job.bullets[0]
          ? doc.heightOfString(String(job.bullets[0]), { width: W - 15, lineGap: GAP }) : 0;
        if (idx > 0) {
          // A dark rule between roles, like the template.
          ensureSpace(46 + firstBulletH);
          doc.moveDown(0.5);
          const ry = doc.y;
          doc.save().moveTo(L - 4, ry).lineTo(L + W, ry).lineWidth(0.9).stroke(INK).restore();
          doc.moveDown(0.75);
        } else {
          ensureSpace(30 + firstBulletH);
        }
        // "Title - Company | Dates", then the role's own one-line summary in italics if the CV has one.
        const head = [job.title.trim(), String(job.company || '').trim()].filter(Boolean).join(' - ');
        const line = [head, String(job.dates || '').trim()].filter(Boolean).join(' | ');
        doc.font(F.sansBold).fontSize(10).fillColor(INK).text(line, L, doc.y, { width: W });
        const sum = String(job.summary || '').trim();
        if (sum) { doc.moveDown(0.1); doc.font(F.sansItal).fontSize(SIZE).fillColor(SOFT).text(sum, L, doc.y, { width: W, lineGap: GAP }); }
        doc.moveDown(0.25);
        for (const b of (job.bullets || [])) if (String(b).trim()) bullet(String(b).trim());
      });
    }

    if (!projectsFirst) projectSection();

    // ── 4. Education ─────────────────────────────────────────────────────────
    // No dates of study: they only tell a recruiter someone's age.
    const edu = (Array.isArray(cv.education) ? cv.education : []).map((e) => e && ({
      title: options.keepStudyDates ? String(e.title || '').trim() : noStudyDates(e.title),
      detail: options.keepStudyDates ? String(e.detail || '').trim() : noStudyDates(e.detail),
    })).filter((e) => e && e.title);
    if (edu.length) {
      sectionHeading('Education + Certifications');
      edu.forEach((e, idx) => {
        ensureSpace(e.detail ? 27 : 14);
        if (idx > 0) doc.moveDown(0.3);
        doc.font(F.sansBold).fontSize(SIZE + 0.3).fillColor(INK).text(e.title, L, doc.y, { width: W });
        if (e.detail) {
          doc.font(F.sansItal).fontSize(SIZE).fillColor(SOFT).text(e.detail.replace(/\s*\|\s*/g, ' | '), L, doc.y, { width: W });
        }
      });
    }

    lastFill = Math.min(1, Math.max(0, (doc.y - doc.page.margins.top) / (doc.page.height - doc.page.margins.top - doc.page.margins.bottom)));
    doc.end();
  });
}

// Tailored CVs aim for ONE page: render, and while it spills onto page 2, drop the least
// important content one step at a time and render again. Order: a bullet from the oldest roles
// (each keeps at least one), then Core Strengths down to 2, then skills down to 2 groups, then the
// third and older roles' bullets. Long careers that still don't fit keep their second page.
// Years since the earliest role started (for the page target).
function careerYears(cv) {
  const ys = (cv.experience || []).flatMap((r) => String(r.dates || '').match(/\b(19|20)\d{2}\b/g) || []).map(Number);
  return ys.length ? new Date().getFullYear() - Math.min(...ys) : 0;
}

// The tailored CV: up to 2 pages for experienced people (the UK standard), 1 page for under 5
// years. Never a last page with only a few lines on it: then it trims to one page less.
async function writeFittedPDF(cv, outputPath, options = {}) {
  const maxPages = careerYears(cv) < 5 ? 1 : 2;
  const stats = {};
  await writeStructuredPDF(cv, outputPath, { ...options, stats });
  const tooLong = stats.pages > maxPages;
  const nearlyEmptyLast = stats.pages > 1 && stats.lastFill < 0.3;
  if (!tooLong && !nearlyEmptyLast) { if (options.stats) Object.assign(options.stats, stats); return cv; }
  return writeOnePagePDF(cv, outputPath, { ...options, targetPages: tooLong ? maxPages : stats.pages - 1 });
}

async function writeOnePagePDF(cv, outputPath, options = {}) {
  const target = options.targetPages || 1;
  const work = JSON.parse(JSON.stringify(cv));
  const steps = [];
  const roles = work.experience || [];
  for (let pass = 0; pass < 3; pass++) {
    for (let i = roles.length - 1; i >= 1; i--) steps.push(() => { if ((roles[i].bullets || []).length > 1) { roles[i].bullets.pop(); return true; } return false; });
  }
  const projs = work.projects || [];
  for (let i = projs.length - 1; i >= 0; i--) steps.push(() => { if (projs[i] && (projs[i].bullets || []).length > 1) { projs[i].bullets = projs[i].bullets.slice(0, 1); return true; } return false; });
  if (roles.length >= 2) steps.push(() => { if (projs.length > 1) { work.projects = projs.splice(0, 1); return true; } return false; });
  steps.push(() => { if ((work.strengths || []).length > 2) { work.strengths = work.strengths.slice(0, 2); return true; } return false; });
  steps.push(() => { if ((work.skills || []).length > 2) { work.skills = work.skills.slice(0, 2); return true; } return false; });
  for (let i = roles.length - 1; i >= 2; i--) steps.push(() => { if ((roles[i].bullets || []).length) { roles[i].bullets = []; return true; } return false; });
  const stats = {};
  await writeStructuredPDF(work, outputPath, { ...options, stats });
  for (const step of steps) {
    if ((stats.pages || 1) <= target) break;
    if (!step()) continue;
    await writeStructuredPDF(work, outputPath, { ...options, stats });
  }
  if (options.stats) options.stats.pages = stats.pages;
  return work;
}

const { cvFileName } = require('./cv_filename');

function buildPaths(savedDir, uploadDir, uploadFilename, jobTitle, company, score, fullName) {
  const date   = new Date().toISOString().slice(0, 10);
  const safe   = s => String(s || '').replace(/[^a-zA-Z0-9 _-]/g, '').replace(/\s+/g, '_').substring(0, 40);
  const jobDir = path.join(savedDir, `${date}_${safe(company)}_${safe(jobTitle)}_${Date.now().toString(36)}`);
  if (!fs.existsSync(jobDir))    fs.mkdirSync(jobDir,    { recursive: true });
  if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

  const saved  = path.join(jobDir, cvFileName(fullName, jobTitle));
  const upload = path.join(uploadDir, uploadFilename);
  return { saved, upload };
}

module.exports = { writePDF, writeStructuredPDF, writeOnePagePDF, writeFittedPDF, careerYears, buildPaths, cvFileName };
