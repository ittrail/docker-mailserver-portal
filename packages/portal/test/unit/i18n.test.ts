import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { t, pickLanguage, dictionaryKeys, instanceVars, appTitle, type InstanceNames } from '../../src/i18n/index.js';
import { html, raw } from '../../src/views/html.js';

test('de and en have exactly the same keys', () => {
  const de = dictionaryKeys('de').sort();
  const en = dictionaryKeys('en').sort();
  assert.deepEqual(en, de);
  assert.ok(de.length > 10);
});

/** Every variable a text uses, plain `{x}` and plural `{x|…|…}` alike. */
const variables = (s: string) => [...s.matchAll(/\{(\w+)[}|]/g)].map((m) => m[1]).sort();
/** The plural forms of a text, by variable. */
const pluralForms = (s: string) => [...s.matchAll(/\{(\w+)\|([^{}]*)\}/g)].map((m) => ({ name: m[1]!, forms: m[2]!.split('|') }));

test('no text is empty and every placeholder exists in both languages', () => {
  for (const key of dictionaryKeys('de')) {
    const d = t('de', key);
    const e = t('en', key);
    assert.ok(d.trim() !== '' && e.trim() !== '', key);
    assert.deepEqual(variables(e), variables(d), `placeholders of ${key}`);
  }
});

/* ---- plural forms ---- */

test('plural: {n|one|other} picks the form for 0, 1 and 2; # stands for the count as given', () => {
  assert.equal(t('de', 'mailboxes.count', { n: 0 }), '0 Postfächer');
  assert.equal(t('de', 'mailboxes.count', { n: 1 }), '1 Postfach');
  assert.equal(t('de', 'mailboxes.count', { n: 2 }), '2 Postfächer');
  assert.equal(t('en', 'mailboxes.count', { n: 0 }), '0 mailboxes');
  assert.equal(t('en', 'mailboxes.count', { n: 1 }), '1 mailbox');
  assert.equal(t('en', 'mailboxes.count', { n: 2 }), '2 mailboxes');
  // a number already formatted for the page counts by its digits
  assert.equal(t('de', 'audit.total', { n: '1.234' }), '1.234 Einträge');
  assert.equal(t('en', 'audit.total', { n: '1,234' }), '1,234 entries');
  assert.equal(t('de', 'audit.total', { n: '1' }), '1 Eintrag');
  // no number at all (a dash for "unknown") takes the other form
  assert.equal(t('de', 'confirm.delete.what', { days: '–' }).includes('nach – Tagen'), true);
});

test('plural: every text with a count, in both languages, for 0, 1 and 2', () => {
  const cases: Array<[string, Record<string, number>, string, [string, string, string], [string, string, string]]> = [
    // key, other vars, the count's name, de for 0/1/2, en for 0/1/2
    ['forgot.lead', {}, 'minutes', ['gilt 0 Minuten.', 'gilt 1 Minute.', 'gilt 2 Minuten.'], ['for 0 minutes.', 'for 1 minute.', 'for 2 minutes.']],
    ['home.status.breaker.value', {}, 'n', ['höchstens 0 Löschungen pro Stunde', 'höchstens 1 Löschung pro Stunde', 'höchstens 2 Löschungen pro Stunde'], ['at most 0 deletions per hour', 'at most 1 deletion per hour', 'at most 2 deletions per hour']],
    ['home.status.trash.value', {}, 'n', ['0 Tage', '1 Tag', '2 Tage'], ['0 days', '1 day', '2 days']],
    ['adminlink.text', {}, 'hours', ['gilt 0 Stunden', 'gilt 1 Stunde', 'gilt 2 Stunden'], ['for 0 hours', 'for 1 hour', 'for 2 hours']],
    ['mailbox.messages', {}, 'n', ['0 Nachrichten', '1 Nachricht', '2 Nachrichten'], ['0 messages', '1 message', '2 messages']],
    ['mailboxes.count', {}, 'n', ['0 Postfächer', '1 Postfach', '2 Postfächer'], ['0 mailboxes', '1 mailbox', '2 mailboxes']],
    ['create.mode.link', {}, 'hours', ['gilt 0 Stunden', 'gilt 1 Stunde', 'gilt 2 Stunden'], ['for 0 hours', 'for 1 hour', 'for 2 hours']],
    ['linkform.hint', {}, 'hours', ['gilt 0 Stunden', 'gilt 1 Stunde', 'gilt 2 Stunden'], ['for 0 hours', 'for 1 hour', 'for 2 hours']],
    ['confirm.delete.what', {}, 'days', ['nach 0 Tagen', 'nach 1 Tag ', 'nach 2 Tagen'], ['after 0 days', 'after 1 day.', 'after 2 days']],
    ['confirm.pointing.foreign', {}, 'n', ['Dazu kommen 0 Einträge', 'Dazu kommt 1 Eintrag', 'Dazu kommen 2 Einträge'], ['0 entries in', '1 entry in', '2 entries in']],
    ['trash.lead', {}, 'days', ['bleiben 0 Tage hier', 'bleiben 1 Tag hier', 'bleiben 2 Tage hier'], ['for 0 days', 'for 1 day', 'for 2 days']],
    ['domains.counts', { deactivated: 0, aliases: 3 }, 'mailboxes', ['0 Postfächer, 0 deaktiviert', '1 Postfach, 0 deaktiviert', '2 Postfächer, 0 deaktiviert'], ['0 mailboxes, 0 deactivated', '1 mailbox, 0 deactivated', '2 mailboxes, 0 deactivated']],
    ['domains.counts', { mailboxes: 3, deactivated: 0 }, 'aliases', ['0 Aliase', '1 Alias', '2 Aliase'], ['0 aliases', '1 alias', '2 aliases']],
    ['f2b.total', {}, 'n', ['0 Sperren', '1 Sperre', '2 Sperren'], ['0 bans', '1 ban', '2 bans']],
    ['f2b.failures', {}, 'n', ['0 Fehlversuche', '1 Fehlversuch', '2 Fehlversuche'], ['0 failures', '1 failure', '2 failures']],
    ['f2b.lines', {}, 'n', ['Letzte Logzeilen (0)', 'Letzte Logzeile (1)', 'Letzte Logzeilen (2)'], ['Latest log lines (0)', 'Latest log line (1)', 'Latest log lines (2)']],
    ['catchall.banner.sendonly', {}, 'n', ['Nur zum Senden (0), ihr Eingang', 'Nur zum Senden (1), sein Eingang', 'Nur zum Senden (2), ihr Eingang'], ['(0), their incoming', '(1), its incoming', '(2), their incoming']],
    ['catchall.add.sendonly', {}, 'n', ['Diese Postfächer (0) haben', 'Dieses Postfach (1) hat', 'Diese Postfächer (2) haben'], ['These mailboxes (0) have', 'This mailbox (1) has', 'These mailboxes (2) have']],
    ['audit.lead', {}, 'days', ['bleiben 0 Tage.', 'bleiben 1 Tag.', 'bleiben 2 Tage.'], ['for 0 days.', 'for 1 day.', 'for 2 days.']],
    ['audit.total', {}, 'n', ['0 Einträge', '1 Eintrag', '2 Einträge'], ['0 entries', '1 entry', '2 entries']],
    ['domains.shown', { n: 0 }, 'total', ['0 von 0 Domains', '0 von 1 Domain', '0 von 2 Domains'], ['0 of 0 domains', '0 of 1 domain', '0 of 2 domains']],
    ['home.counter.of', {}, 'total', ['von 0 Domains', 'von 1 Domain', 'von 2 Domains'], ['of 0 domains', 'of 1 domain', 'of 2 domains']],
    ['dns.problem.missing', { checks: 0 }, 'n', ['0 fehlen', '0 fehlt', '0 fehlen'], ['0 are missing', '0 is missing', '0 are missing']],
  ];
  for (const [key, vars, name, de, en] of cases) {
    for (const [i, count] of [0, 1, 2].entries()) {
      const d = t('de', key, { ...vars, [name]: count });
      const e = t('en', key, { ...vars, [name]: count });
      assert.ok(d.includes(de[i]!), `${key} de ${count}: ${JSON.stringify(d)} should contain ${JSON.stringify(de[i])}`);
      assert.ok(e.includes(en[i]!), `${key} en ${count}: ${JSON.stringify(e)} should contain ${JSON.stringify(en[i])}`);
      assert.doesNotMatch(d + e, /[{}|#]/, `${key} ${count}: nothing of the syntax is left`);
    }
  }
});

test('plural forms: exactly two per variable, the same variables in both languages', () => {
  for (const key of dictionaryKeys('de')) {
    for (const lang of ['de', 'en'] as const) {
      for (const p of pluralForms(t(lang, key))) assert.equal(p.forms.length, 2, `${lang} ${key} {${p.name}|…}`);
    }
    const names = (lang: 'de' | 'en') => pluralForms(t(lang, key)).map((p) => p.name).sort();
    assert.deepEqual(names('en'), names('de'), `plural variables of ${key}`);
  }
});

/** Variables that hold a number of things. */
const COUNT_VARS = new Set(['n', 'days', 'hours', 'minutes', 'mailboxes', 'aliases', 'active', 'deactivated', 'page', 'pages', 'total', 'count']);
/** Texts where a count stands without a word that depends on it ("Limit 5", "Seite 2 von 3"). */
const COUNT_WITHOUT_PLURAL = new Set(['mailboxes.limit', 'flash.limit_set', 'f2b.pageof', 'domain.fact.mailboxes.value', 'domains.counts', 'domains.shown']);

test('every text with a count uses a plural form, except the few where no word depends on it', () => {
  const plain: string[] = [];
  for (const key of dictionaryKeys('de')) {
    for (const lang of ['de', 'en'] as const) {
      // the raw text, without the plural forms
      const rawText = t(lang, key).replace(/\{\w+\|[^{}]*\}/g, '');
      if ([...rawText.matchAll(/\{(\w+)\}/g)].some((m) => COUNT_VARS.has(m[1]!))) plain.push(key);
    }
  }
  assert.deepEqual([...new Set(plain)].sort(), [...COUNT_WITHOUT_PLURAL].sort());
});

test('a missing key throws', () => {
  assert.throws(() => t('de', 'no.such.key'), /no\.such\.key/);
  assert.throws(() => t('en', 'no.such.key'), /no\.such\.key/);
});

test('placeholders are filled', () => {
  assert.equal(t('de', 'app.header', { label: 'mx1' }), 'Mail-Verwaltung · mx1');
  assert.equal(t('en', 'app.header', { label: 'mx1' }), 'Mail administration · mx1');
  assert.equal(t('de', 'app.header.operator', { label: 'mx1', operator: 'Example Hosting' }), 'Example Hosting Mail-Verwaltung · mx1');
  assert.equal(t('en', 'app.header.operator', { label: 'mx1', operator: 'Example Hosting' }), 'Example Hosting mail administration · mx1');
});

/* ---- instance names ---- */

const WITHOUT: InstanceNames = { operatorName: '', signinName: null };
const WITH: InstanceNames = { operatorName: 'Example Hosting', signinName: 'Example Login' };

test('instance names: {operator} is OPERATOR_NAME; {signin} is SIGNIN_NAME or the default of the language', () => {
  assert.deepEqual(instanceVars('de', WITHOUT), { operator: '', signin: 'Anmeldedienst' });
  assert.deepEqual(instanceVars('en', WITHOUT), { operator: '', signin: 'sign-in service' });
  assert.deepEqual(instanceVars('de', WITH), { operator: 'Example Hosting', signin: 'Example Login' });
  assert.equal(appTitle('de', WITHOUT), 'Mail-Verwaltung');
  assert.equal(appTitle('en', WITHOUT), 'Mail administration');
  assert.equal(appTitle('de', WITH), 'Example Hosting Mail-Verwaltung');
  assert.equal(appTitle('en', WITH), 'Example Hosting mail administration');
});

/** A value for each variable of a text other than the instance names; counts as `count`. */
function sampleVars(text: string, count: number): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const name of variables(text)) if (name !== undefined && name !== 'operator' && name !== 'signin') out[name] = COUNT_VARS.has(name) ? count : `v-${name}`;
  return out;
}

test('every text renders without a leftover placeholder or a stray space, with and without OPERATOR_NAME and SIGNIN_NAME, in both languages', () => {
  const problems: string[] = [];
  for (const key of dictionaryKeys('de')) {
    const operatorOnly = key.endsWith('.operator');
    for (const lang of ['de', 'en'] as const) {
      const rawText = t(lang, key);
      if (rawText.includes('{operator}') !== operatorOnly) problems.push(`${lang} ${key}: {operator} only in keys ending in .operator, and always there`);
      for (const names of operatorOnly ? [WITH] : [WITHOUT, WITH]) {
        for (const count of [1, 2]) {
          const s = t(lang, key, { ...instanceVars(lang, names), ...sampleVars(rawText, count) });
          const label = `${lang} ${key} (${names.operatorName ? 'with' : 'without'} names, ${count}): ${JSON.stringify(s)}`;
          if (/[{}]/.test(s)) problems.push(`${label}: placeholder left`);
          if (/ {2}/.test(s)) problems.push(`${label}: double space`);
          if (s !== s.trim()) problems.push(`${label}: space at an end`);
          if (/ [.,;:!?)](\s|$)/.test(s)) problems.push(`${label}: space before a punctuation mark`);
          if (/\b(undefined|null)\b/.test(s)) problems.push(`${label}: undefined or null`);
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('the sign-in is never named literally: every text about it uses {signin}', () => {
  for (const key of dictionaryKeys('de')) {
    if (key === 'signin.default_name') continue;
    for (const lang of ['de', 'en'] as const) {
      assert.doesNotMatch(t(lang, key), /Anmeldedienst|sign-in service|-Login\b/, `${lang} ${key}`);
    }
  }
  assert.equal(t('de', 'signin.default_name'), 'Anmeldedienst');
});

test('pickLanguage: cookie, then Accept-Language by weight, then German', () => {
  const req = (headers: Record<string, string>) => ({ headers });
  assert.equal(pickLanguage(req({ 'accept-language': 'en-GB,de;q=0.5' })), 'en');
  assert.equal(pickLanguage(req({ 'accept-language': 'fr' })), 'de');
  assert.equal(pickLanguage(req({ 'accept-language': 'fr-CH, en;q=0.8, de;q=0.9' })), 'de');
  assert.equal(pickLanguage(req({ 'accept-language': 'fr-CH, en;q=0.9, de;q=0.8' })), 'en');
  assert.equal(pickLanguage(req({})), 'de');
  assert.equal(pickLanguage(req({ cookie: 'x=1; lang=en', 'accept-language': 'de' })), 'en');
  assert.equal(pickLanguage(req({ cookie: 'lang=fr', 'accept-language': 'en' })), 'en');
});

test('html escapes every interpolated value unless it is raw() or html', () => {
  const evil = '<script>alert("x")</script>';
  assert.equal(html`<p>${evil}</p>`.value, '<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>');
  assert.equal(html`<p title="${`" onmouseover="x`}"></p>`.value, '<p title="&quot; onmouseover=&quot;x"></p>');
  assert.equal(html`<p>${raw('<b>ok</b>')}</p>`.value, '<p><b>ok</b></p>');
  assert.equal(html`<ul>${['<a>', html`<li>b</li>`]}</ul>`.value, '<ul>&lt;a&gt;<li>b</li></ul>');
  assert.equal(html`${null}${undefined}${false}${0}`.value, '0');
});

/* ---- no user-visible word in a template outside the dictionaries ---- */

const TEMPLATE_DIRS = ['views', 'pages'].map((d) => path.resolve(__dirname, '../../../src', d));

function viewFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? viewFiles(full) : full.endsWith('.ts') ? [full] : [];
  });
}

/** The literal parts of every html`…` template in a file, joined with a placeholder. */
function templates(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText() === 'html') {
      const tpl = node.template;
      if (ts.isNoSubstitutionTemplateLiteral(tpl)) out.push(tpl.text);
      else out.push([tpl.head.text, ...tpl.templateSpans.map((s) => s.literal.text)].join('\u0001'));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const WORD = /[A-Za-zÄÖÜäöüß]{2,}/;

test('no template in src/views or src/pages contains a user-visible word outside the dictionaries', () => {
  const files = TEMPLATE_DIRS.flatMap((d) => viewFiles(d));
  assert.ok(files.length >= 3, 'view files found');
  const problems: string[] = [];
  for (const file of files) {
    for (const tpl of templates(file)) {
      // attributes people read
      for (const m of tpl.matchAll(/\s(title|placeholder|aria-label|alt|label)="([^"\u0001]*)"/g)) {
        if (WORD.test(m[2]!)) problems.push(`${path.basename(file)}: ${m[1]}="${m[2]}"`);
      }
      const text = tpl
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<!doctype[^>]*>/gi, '')
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&[a-z#0-9]+;/gi, ' ');
      for (const chunk of text.split('\u0001')) {
        if (WORD.test(chunk)) problems.push(`${path.basename(file)}: ${JSON.stringify(chunk.trim().slice(0, 60))}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
