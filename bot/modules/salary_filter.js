// Salary pre-filter — parse the minimum salary from a JD and compare
// against the user's salary expectation. Returns true if acceptable.

function extractMinSalary(text) { const r = extractSalaryRange(text); return r ? r.min : null; }

// { min, max } of the first salary in the advert (max = min when only one figure is given).
function extractSalaryRange(text) {
  if (!text) return null;
  const t = text.replace(/,/g, '');

  const patterns = [
    // £30,000 - £45,000 / $50k-$70k
    /[£$€]\s*(\d+(?:\.\d+)?)\s*k?\s*[-–to]+\s*[£$€]?\s*(\d+(?:\.\d+)?)\s*k?/i,
    // 30,000 - 45,000 per year / pa / annually
    /(\d+(?:\.\d+)?)\s*k?\s*[-–to]+\s*(\d+(?:\.\d+)?)\s*k?\s*(?:per year|p\.?a\.?|annually|\/yr)/i,
    // up to £50,000
    /up to\s*[£$€]?\s*(\d+(?:\.\d+)?)\s*k?/i,
    // from £30,000
    /from\s*[£$€]?\s*(\d+(?:\.\d+)?)\s*k?/i,
    // salary: £35000
    /salary[:\s]+[£$€]?\s*(\d{4,})/i,
  ];

  for (const pat of patterns) {
    const m = t.match(pat);
    if (m) {
      const num = (x) => { const raw = parseFloat(x); return raw < 1000 ? raw * 1000 : raw; };
      const min = num(m[1]);
      if (!(min > 0)) return null;
      const max = m[2] ? num(m[2]) : min;
      return { min, max: max >= min ? max : min };
    }
  }
  return null;
}

function parseSalaryExpectation(str) {
  if (!str) return null;
  const clean = String(str).replace(/[£$€\s,]/g, '').toLowerCase();
  const val = parseFloat(clean.replace('k', ''));
  if (isNaN(val)) return null;
  return clean.includes('k') ? val * 1000 : val;
}

// Returns true if the job should be processed (salary acceptable or unknown).
function isAcceptable(description, salaryExpectation) {
  const minExpected = parseSalaryExpectation(salaryExpectation);
  if (!minExpected) return true; // no salary filter configured

  const range = extractSalaryRange(description);
  if (!range) return true; // salary not stated: don't filter

  // Judge the TOP of the band (a £28k to £34k job can pay a £32k ask), with 10% leeway.
  return range.max >= minExpected * 0.90;
}

module.exports = { isAcceptable, extractMinSalary, extractSalaryRange };
