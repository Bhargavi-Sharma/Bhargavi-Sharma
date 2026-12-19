/* Auto-fill (and optionally submit) a job application form. Works across
 * both Ashby (plain-text inputs, hidden checkboxes toggled via adjacent
 * Yes/No buttons) and Greenhouse (react-select listbox widgets for
 * country/yes-no/dropdown questions, native checkboxes, and a label `*`
 * suffix instead of the HTML `required` attribute) by probing each
 * field's actual interaction behavior at runtime rather than assuming a
 * fixed structure per site.
 *
 * Usage:
 *   node autofill.js <url> [--submit] [--answers answers.json] [--out result.json]
 *
 * Safety rule: if any REQUIRED field can't be answered from profile.json
 * or the supplied --answers file, the script stops before clicking
 * submit and reports exactly which field(s) are unanswered. It never
 * fabricates an answer to a question it doesn't recognize.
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

function stripRequiredMark(label) {
  return (label || '').replace(/\*\s*$/, '').trim();
}

// label substring (lowercased, "*" stripped) -> text value to type
const TEXT_FIELD_RULES = [
  [/^name$/, contact.name],
  [/first name/, contact.first_name || contact.name],
  [/last name/, contact.last_name || ''],
  [/^email$/, contact.email],
  [/phone/, contact.phone],
  [/linkedin/, contact.linkedin],
  [/github/, contact.github],
  [/twitter|x profile/, ''],
  [/location \(city\)/, 'Gurugram'],
  [/^location$/, 'Gurugram, Haryana, India'],
  [/current location/, std.current_location || 'Gurugram, Haryana, India'],
  [/notice period/, std.notice_period || ''],
];

// Values used when a field turns out to be a click-to-select listbox
// (react-select / combobox), keyed the same way, used to pick the
// matching option rather than typed in directly.
const LISTBOX_FIELD_RULES = [
  [/^country$/, 'India'],
  [/country of residence/, 'India'],
  [/passport country/, 'India'],
];

// label substring -> desired Yes/No answer for legal eligibility questions,
// whether rendered as toggle buttons (Ashby), a listbox (Greenhouse), or a
// plain checkbox.
const YESNO_RULES = [
  [/sponsorship/, wantsSponsorship ? 'Yes' : 'No'],
  [/authorized to work/, wantsSponsorship ? 'No' : 'Yes'],
  [/legally authorized/, wantsSponsorship ? 'No' : 'Yes'],
  [/willing to work full-?time onsite|work onsite|on-?site in/, 'No'],
  [/over the age of 18|at least 18 years/, 'Yes'],
  [/employed by .* before|previously employed/, 'No'],
  // Greenhouse's standard "Point of Data Transfer" consent checkbox --
  // acknowledging the company will process the data just submitted per
  // its privacy notice. A prerequisite to submit any application at all,
  // not a substantive/optional disclosure, so safe to accept by default.
  [/^acknowledge\/confirm$/, 'Yes'],
];

// label substring -> preference order of option text substrings to click
// in a "how did you hear about us"-style fixed-choice dropdown. Content is
// inert (doesn't affect eligibility), so pick the most truthful-ish
// available option rather than leaving it unanswered.
const CHOICE_PREFERENCE_RULES = [
  [/how did you hear/, ['company website', 'career', 'website', 'linkedin', 'job board', 'other']],
];

function norm(label) {
  return stripRequiredMark(label).toLowerCase();
}

function matchRule(label, rules) {
  const l = norm(label);
  if (!l) return null;
  for (const [re, val] of rules) {
    if (re.test(l)) return val;
  }
  return null;
}

function matchExtraAnswer(label) {
  const l = norm(label);
  if (!l) return null;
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

  try {
    const applyBtn = page.getByRole('button', { name: /^apply|apply for this job/i }).first();
    const applyLink = page.getByRole('link', { name: /^apply|apply for this job/i }).first();
    if (await applyBtn.count()) { await applyBtn.click(); await page.waitForTimeout(1500); }
    else if (await applyLink.count()) { await applyLink.click(); await page.waitForTimeout(1500); }
  } catch (e) { /* already on application page */ }

  const scanFn = () => {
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
      const rawRequired = el.required || el.getAttribute('aria-required') === 'true';
      const starRequired = /\*\s*$/.test((label || '').trim());
      out.push({
        tag: el.tagName.toLowerCase(), type: el.type || null,
        id: el.id || null, name: el.name || null,
        required: rawRequired || starRequired,
        label,
      });
    });
    return out;
  };

  const scan = await page.evaluate(scanFn);
  const unanswered = [];
  const filledLog = [];

  for (const f of scan) {
    if (f.type === 'file') continue;
    if (f.tag === 'select') continue; // native <select> not seen yet; add if encountered
    const sel = f.id ? `[id="${f.id}"]` : (f.name ? `[name="${f.name}"]` : null);
    if (!sel) continue;
    const locator = page.locator(sel).first();
    const cleanLabel = stripRequiredMark(f.label);

    if (f.type === 'checkbox') {
      const answer = matchExtraAnswer(f.label) ?? matchRule(f.label, YESNO_RULES);
      const wantChecked = answer === 'Yes' || answer === true;
      if (answer == null) {
        if (f.required) unanswered.push({ label: cleanLabel, kind: 'checkbox', id: f.id, name: f.name });
        continue;
      }
      // Try a direct click first (plain Greenhouse-style checkbox).
      let ok = false;
      try {
        await locator.click({ timeout: 2000 });
        ok = true;
      } catch (e) {
        // Fall back to Ashby's pattern: a hidden checkbox driven by
        // adjacent Yes/No submit-buttons matched by proximity to this
        // field's question text.
        ok = await page.evaluate(({ labelText, answerText }) => {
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
        }, { labelText: f.label, answerText: wantChecked ? 'Yes' : 'No' });
      }
      filledLog.push({ label: cleanLabel, value: wantChecked ? 'Yes' : 'No', ok });
      if (!ok && f.required) unanswered.push({ label: cleanLabel, kind: 'checkbox-click-failed', id: f.id, name: f.name });
      continue;
    }

    if (f.tag !== 'textarea' && f.type !== 'text' && f.type !== 'email' && f.type !== 'tel') continue;

    // Resolve a value to try, from whichever rule set recognizes this
    // label (a listbox-style country field and a plain free-text field
    // are told apart by what actually happens when we type into them,
    // not by guessing from the label up front).
    const extra = matchExtraAnswer(f.label);
    const listboxValue = matchRule(f.label, LISTBOX_FIELD_RULES);
    const yesNoValue = matchRule(f.label, YESNO_RULES);
    const preference = matchRule(f.label, CHOICE_PREFERENCE_RULES);
    const plainValue = matchRule(f.label, TEXT_FIELD_RULES);
    const target = extra ?? listboxValue ?? yesNoValue ?? plainValue;

    if (target == null && preference == null) {
      if (f.required) unanswered.push({ label: cleanLabel, kind: f.tag, id: f.id, name: f.name });
      continue;
    }

    // "Listbox" here covers any widget (react-select, Google Places
    // autocomplete, a plain <select> reskinned as a div) where typing
    // opens a list of pickable options elsewhere in the DOM. Comparing
    // option-element counts before/after typing -- rather than after a
    // bare click -- is what actually triggers these: a static visibility
    // check and even a mere click (vs. real keystrokes) both missed the
    // Google Places picker on a Location field in testing, and a plain
    // `.fill()` set the DOM value without updating the framework's own
    // state, so the value silently vanished again on blur.
    const countVisibleOptions = () => page.evaluate(() => {
      const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      return Array.from(document.querySelectorAll('[role="option"], [class*="option"], li[id*="option"], [class*="pac-item"]'))
        .filter(visible).length;
    });

    let outcome = null; // {value, viaOption}
    try {
      const before = await countVisibleOptions();
      await locator.click({ timeout: 5000 });
      await locator.fill('').catch(() => {});
      if (target != null) {
        await page.keyboard.type(String(target), { delay: 25 });
      }
      await page.waitForTimeout(600);
      const after = await countVisibleOptions();

      if (after > before) {
        const clicked = await page.evaluate(({ target, preference }) => {
          const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
          const opts = Array.from(document.querySelectorAll('[role="option"], [class*="option"], li[id*="option"], [class*="pac-item"]')).filter(visible);
          if (target) {
            const exact = opts.find(o => o.innerText.trim().toLowerCase().startsWith(String(target).toLowerCase()));
            if (exact) { exact.click(); return exact.innerText.trim(); }
          }
          if (preference) {
            for (const pref of preference) {
              const hit = opts.find(o => o.innerText.trim().toLowerCase().includes(pref));
              if (hit) { hit.click(); return hit.innerText.trim(); }
            }
          }
          return null;
        }, { target, preference });
        if (clicked) outcome = { value: clicked, viaOption: true };
        await page.keyboard.press('Escape').catch(() => {});
      } else if (target != null) {
        outcome = { value: target, viaOption: false };
      }
    } catch (e) {
      unanswered.push({ label: cleanLabel, kind: 'fill-error', error: e.message });
      continue;
    }

    if (!outcome) {
      if (f.required) unanswered.push({ label: cleanLabel, kind: 'no-usable-value', id: f.id, name: f.name });
      continue;
    }

    // Verify the value actually persisted after moving focus away -- but
    // only for a plain free-typed value. A widget where we clicked a real
    // matching option (outcome.viaOption) routinely clears its own search
    // input as part of registering the selection elsewhere in the DOM, so
    // re-reading that input's value would always look empty and isn't
    // evidence of anything; having already matched and clicked a concrete
    // option is the stronger confirmation.
    if (!outcome.viaOption) {
      await page.keyboard.press('Tab').catch(() => {});
      await page.waitForTimeout(200);
      let persisted = null;
      try { persisted = await locator.inputValue(); } catch (e) { /* not a simple input */ }

      if (persisted !== null && persisted.trim() === '') {
        if (f.required) {
          unanswered.push({ label: cleanLabel, kind: 'value-did-not-persist', id: f.id, name: f.name, attempted: outcome.value });
        }
        continue;
      }
    }

    filledLog.push({ label: cleanLabel, value: outcome.value });
  }

  // Resume upload.
  try {
    const resumeInput = page.locator('input[type="file"]').first();
    if (await resumeInput.count()) {
      await resumeInput.setInputFiles(RESUME_PATH);
      filledLog.push({ label: 'Resume', value: RESUME_PATH });
      await page.waitForTimeout(1500);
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
