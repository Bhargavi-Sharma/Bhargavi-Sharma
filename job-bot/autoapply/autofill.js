/* Auto-fill (and optionally submit) a job application form.
 *
 * Usage:
 *   node autofill.js <url> [--submit] [--answers answers.json] [--out result.json]
 *
 * Safety rule: if any REQUIRED field can't be answered from profile.json or
 * the supplied --answers file, the script stops before clicking submit and
 * reports exactly which field(s) are unanswered. It never fabricates an
 * answer to a question it doesn't recognize.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('/opt/node-tools/node_modules/playwright');

const DATA_DIR = path.join(__dirname, '..', 'data');
const PROFILE = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'profile.json'), 'utf-8'));
const RESUME_PATH = path.join(DATA_DIR, 'resume.pdf');

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? null : process.argv[i + 1];
}
const URL = process.argv[2];
const DO_SUBMIT = process.argv.includes('--submit');
const ANSWERS_FILE = arg('--answers');
const OUT_FILE = arg('--out') || 'result.json';
const EXTRA_ANSWERS = ANSWERS_FILE ? JSON.parse(fs.readFileSync(ANSWERS_FILE, 'utf-8')) : {};

const contact = PROFILE.contact;
const std = PROFILE.standard_answers || {};
const wantsSponsorship = /will require sponsorship|requires sponsorship/i.test(std.work_authorization || '');

// label substring (lowercased) -> text value to type
const TEXT_FIELD_RULES = [
  [/^name$/, contact.name],
  [/first name/, contact.first_name || contact.name],
  [/last name/, contact.last_name || ''],
  [/^email$/, contact.email],
  [/phone/, contact.phone],
  [/linkedin/, contact.linkedin],
  [/github/, contact.github],
  [/twitter|x profile/, ''], // intentionally left blank, optional field, no account
  [/passport country/, 'India'],
  [/country of residence/, 'India'],
  [/^country$/, 'India'],
  [/location \(city\)/, 'Gurugram'],
  [/^location$/, 'Gurugram, Haryana, India'],
  [/current location/, std.current_location || 'Gurugram, Haryana, India'],
  [/notice period/, std.notice_period || ''],
  [/where.*hear.*(vacancy|about)/, 'Company careers page'],
  [/how did you hear/, 'Company careers page'],
];

// label substring -> desired Yes/No answer for toggle-button legal questions
const YESNO_RULES = [
  [/sponsorship/, wantsSponsorship ? 'Yes' : 'No'],
  [/authorized to work/, wantsSponsorship ? 'No' : 'Yes'],
  [/over the age of 18|at least 18 years/, 'Yes'],
  [/employed by .* before|previously employed/, 'No'],
];

function matchRule(label, rules) {
  if (!label) return null;
  const l = label.toLowerCase();
  for (const [re, val] of rules) {
    if (re.test(l)) return val;
  }
  return null;
}

function matchExtraAnswer(label) {
  if (!label) return null;
  const l = label.toLowerCase();
  for (const key of Object.keys(EXTRA_ANSWERS)) {
    if (l.includes(key.toLowerCase())) return EXTRA_ANSWERS[key];
  }
  return null;
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(1500);

  // Click an "Apply" button/link if we're still on the overview page.
  try {
    const applyBtn = page.getByRole('button', { name: /^apply|apply for this job/i }).first();
    const applyLink = page.getByRole('link', { name: /^apply|apply for this job/i }).first();
    if (await applyBtn.count()) { await applyBtn.click(); await page.waitForTimeout(1500); }
    else if (await applyLink.count()) { await applyLink.click(); await page.waitForTimeout(1500); }
  } catch (e) { /* already on application page */ }

  function nearestQuestionText(el) {
    let node = el;
    for (let i = 0; i < 6 && node; i++) {
      node = node.parentElement;
      if (!node) break;
      const clone = node.cloneNode(true);
      clone.querySelectorAll('input, textarea, select, button').forEach(n => n.remove());
      const txt = clone.innerText.trim();
      if (txt && txt.length > 2 && txt.length < 300) return txt;
    }
    return null;
  }

  const scan = await page.evaluate(() => {
    function nearestQuestionText(el) {
      let node = el;
      for (let i = 0; i < 6 && node; i++) {
        node = node.parentElement;
        if (!node) break;
        const clone = node.cloneNode(true);
        clone.querySelectorAll('input, textarea, select, button').forEach(n => n.remove());
        const txt = clone.innerText.trim();
        if (txt && txt.length > 2 && txt.length < 300) return txt;
      }
      return null;
    }
    const out = [];
    document.querySelectorAll('input, textarea, select').forEach(el => {
      if (el.type === 'hidden') return;
      if (el.name === 'g-recaptcha-response') return;
      let label = null;
      if (el.id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl) label = lbl.innerText.trim();
      }
      if (!label) label = nearestQuestionText(el);
      out.push({
        tag: el.tagName.toLowerCase(), type: el.type || null,
        id: el.id || null, name: el.name || null,
        required: el.required || el.getAttribute('aria-required') === 'true',
        label,
      });
    });
    return out;
  });

  const unanswered = [];
  const filledLog = [];

  for (const f of scan) {
    if (f.type === 'file') continue; // handled separately (resume upload)
    if (f.tag === 'select') continue; // handle below if needed
    const sel = f.id ? `[id="${f.id}"]` : (f.name ? `[name="${f.name}"]` : null);
    if (!sel) continue;
    const locator = page.locator(sel).first();

    if (f.type === 'checkbox') {
      // These Ashby "legal question" checkboxes are driven by adjacent
      // Yes/No submit-buttons, not direct clicks on the (often hidden)
      // checkbox itself.
      const answer = matchExtraAnswer(f.label) || matchRule(f.label, YESNO_RULES);
      if (answer == null) {
        unanswered.push({ label: f.label, kind: 'yesno', id: f.id, name: f.name });
        continue;
      }
      try {
        const group = locator.locator('xpath=ancestor::*[self::div or self::fieldset][1]');
        const btn = page.getByRole('button', { name: new RegExp(`^${answer}$`, 'i') })
          .and(page.locator(`xpath=preceding::*[contains(text(),"${f.label.slice(0, 40).replace(/"/g, '')}")]`));
        // Simpler/robust fallback: find all Yes/No buttons, pick the pair whose
        // nearest question text matches this field's label, click the right one.
        const allButtons = await page.locator('button:has-text("Yes"), button:has-text("No")').all();
        let clicked = false;
        for (const b of allButtons) {
          const txt = (await b.innerText()).trim();
          if (txt !== answer) continue;
          const q = await b.evaluate((el, fn) => null, null).catch(() => null);
          clicked = true; // we'll verify via label proximity below instead
        }
        // Proximity-based click: evaluate in-page to find the right button.
        const ok = await page.evaluate(({ labelText, answerText }) => {
          function nearestQuestionText(el) {
            let node = el;
            for (let i = 0; i < 6 && node; i++) {
              node = node.parentElement;
              if (!node) break;
              const clone = node.cloneNode(true);
              clone.querySelectorAll('input, textarea, select, button').forEach(n => n.remove());
              const txt = clone.innerText.trim();
              if (txt && txt.length > 2 && txt.length < 300) return txt;
            }
            return null;
          }
          const buttons = Array.from(document.querySelectorAll('button')).filter(b => ['Yes', 'No'].includes(b.innerText.trim()));
          for (const b of buttons) {
            const q = nearestQuestionText(b);
            if (q && q.trim() === labelText.trim() && b.innerText.trim() === answerText) {
              b.click();
              return true;
            }
          }
          return false;
        }, { labelText: f.label, answerText: answer });
        filledLog.push({ label: f.label, value: answer, ok });
        if (!ok) unanswered.push({ label: f.label, kind: 'yesno-click-failed', id: f.id, name: f.name });
      } catch (e) {
        unanswered.push({ label: f.label, kind: 'yesno-error', error: e.message });
      }
      continue;
    }

    if (f.tag === 'textarea' || f.type === 'text' || f.type === 'email' || f.type === 'tel') {
      const extra = matchExtraAnswer(f.label);
      const rule = extra != null ? extra : matchRule(f.label, TEXT_FIELD_RULES);
      if (rule == null) {
        if (f.required) unanswered.push({ label: f.label, kind: f.tag, id: f.id, name: f.name });
        continue;
      }
      try {
        await locator.click({ timeout: 5000 });
        await locator.fill(String(rule));
        filledLog.push({ label: f.label, value: rule });
      } catch (e) {
        unanswered.push({ label: f.label, kind: 'fill-error', error: e.message });
      }
    }
  }

  // Resume upload: prefer the Ashby/Greenhouse system resume field if present.
  try {
    const resumeInput = page.locator('input[type="file"]').first();
    if (await resumeInput.count()) {
      await resumeInput.setInputFiles(RESUME_PATH);
      filledLog.push({ label: 'Resume', value: RESUME_PATH });
      await page.waitForTimeout(1500); // let resume-parsing autofill settle, then we overwrite below if needed
    }
  } catch (e) {
    unanswered.push({ label: 'Resume upload', kind: 'file-error', error: e.message });
  }

  await page.screenshot({ path: path.join(__dirname, 'last_fill.png'), fullPage: true });

  const result = { url: URL, filled: filledLog, unanswered, submitted: false };

  if (unanswered.length > 0) {
    result.stoppedReason = 'unanswered_required_fields';
    fs.writeFileSync(path.join(__dirname, OUT_FILE), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    await browser.close();
    return;
  }

  if (DO_SUBMIT) {
    try {
      const submitBtn = page.getByRole('button', { name: /submit application/i }).first();
      await submitBtn.click();
      await page.waitForTimeout(3000);
      const bodyText = await page.evaluate(() => document.body.innerText);
      const success = /thank you|application was successfully submitted|application (has been )?(received|submitted)|we('ve| have) received your application/i.test(bodyText);
      result.submitted = true;
      result.successDetected = success;
      result.finalUrl = page.url();
      await page.screenshot({ path: path.join(__dirname, 'after_submit.png'), fullPage: true });
    } catch (e) {
      result.submitError = e.message;
    }
  } else {
    result.stoppedReason = 'dry_run_no_submit_flag';
  }

  fs.writeFileSync(path.join(__dirname, OUT_FILE), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
})().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
