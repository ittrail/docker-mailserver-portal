/**
 * The fail2ban thresholds page, server admins only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp, type Client } from '../helpers.js';
import * as admins from '../../src/db/admins.js';
import type { FakeOptions } from '../fake-worker.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(fake: FakeOptions = {}): Promise<TestApp> {
  const a = await startApp({ fake });
  apps.push(a);
  const now = a.clock.now();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);
  return a;
}

const PAGE = '/admin/fail2ban/settings';

function save(c: Client, form: Partial<Record<'maxRetry' | 'findTime' | 'findUnit' | 'banTime' | 'banUnit', string>>) {
  return c.submit(PAGE, PAGE, { maxRetry: '6', findTime: '7', findUnit: 'days', banTime: '7', banUnit: 'days', ...form });
}

/** The text inside the element with this testid (tags removed, spaces collapsed). */
function textOf(body: string, testid: string): string {
  const m = new RegExp(`data-testid="${testid}"[^>]*>([\\s\\S]*?)</(dd|p|span|div|li)>`).exec(body);
  return m ? m[1]!.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';
}

test('the page shows the values in force, the image values and each jail; a jail with its own value says so', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const list = await (await root.get('/admin/fail2ban')).text();
  assert.match(list, /href="\/admin\/fail2ban\/settings" data-testid="f2b-settings-link"/);
  const res = await root.get(PAGE);
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.equal(textOf(body, 'f2b-common-maxretry'), '6 Treffer');
  assert.equal(textOf(body, 'f2b-common-findtime'), '7 Tage');
  assert.equal(textOf(body, 'f2b-common-bantime'), '7 Tage');
  assert.match(textOf(body, 'f2b-common-signins'), /3 falsche Anmeldungen/);
  assert.match(textOf(body, 'f2b-image'), /6 Treffer, Zeitraum 7 Tage, Sperrdauer 7 Tage/);
  assert.match(body, /data-testid="f2b-not-customized"/);
  for (const jail of ['custom', 'dovecot', 'postfix', 'postfix-sasl']) assert.match(body, new RegExp(`data-testid="f2b-jail-${jail}"`), jail);
  assert.equal(textOf(body, 'f2b-jail-custom-bantime'), '180 Tage');
  assert.match(textOf(body, 'f2b-jail-own-custom'), /Sperrdauer/);
  assert.doesNotMatch(body, /data-testid="f2b-jail-own-dovecot"/);
  assert.doesNotMatch(body, /data-testid="f2b-jail-unsync-/);
  // the form shows the values in the largest unit that divides evenly
  assert.match(body, /name="findTime" value="7"/);
  assert.match(body, /<option value="days" selected>/);
  assert.match(body, /data-testid="f2b-settings-form"/);
  // the ban-time field says, before saving, that current bans move with it (decision on request 4)
  assert.doesNotMatch(body, /f2b-bans-keep|behalten ihr Ablaufdatum/);
  const field = body.slice(body.indexOf('id="f2b-bantime"'), body.indexOf('data-testid="f2b-settings-submit"'));
  assert.match(field, /aria-describedby="f2b-bantime-hint f2b-bantime-current"/);
  assert.equal(
    textOf(field, 'f2b-bantime-current'),
    'Eine geänderte Sperrdauer gilt sofort auch für laufende Sperren, die seit dem letzten Start des Mailservers entstanden sind: Ihr Ende verschiebt sich. Ältere Sperren behalten ihr Ende; beim nächsten Start des Mailservers gilt für sie höchstens die dann eingestellte Sperrdauer.',
  );
  assert.doesNotMatch(body, /data-testid="f2b-reset-form"/, 'nothing to restore yet');
  root.cookies.set('lang', 'en');
  const en = await (await root.get(PAGE)).text();
  assert.equal(textOf(en, 'f2b-common-findtime'), '7 days');
  assert.match(textOf(en, 'f2b-common-signins'), /3 failed sign-ins/);
  assert.equal(
    textOf(en, 'f2b-bantime-current'),
    'A changed ban duration applies at once to current bans made since the mail server last started: their end moves. Older bans keep their end; when the mail server next starts, they last at most the ban duration set then.',
  );
});

test('saving 6 / 7 d / 7 d sends exactly {6, 604800, 604800}; other units are converted', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const r = await save(root, {});
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), PAGE);
  assert.deepEqual(a.fake.callsOf('fail2ban.settings.set').map((c) => c.params), [{ maxRetry: 6, findTimeSeconds: 604_800, banTimeSeconds: 604_800 }]);
  const body = await (await root.get(PAGE)).text();
  assert.match(body, /data-testid="flash-f2b-saved"/);
  // a changed ban time moves current bans too (decision on request 4): the flash claims no "new bans only"
  assert.equal(textOf(body, 'flash-f2b-saved'), 'Die Schwellen sind gespeichert.');
  await save(root, { maxRetry: ' 4 ', findTime: '90', findUnit: 'minutes', banTime: '36', banUnit: 'hours' });
  assert.deepEqual(a.fake.callsOf('fail2ban.settings.set')[1]!.params, { maxRetry: 4, findTimeSeconds: 5400, banTimeSeconds: 129_600 });
  const after = await (await root.get(PAGE)).text();
  assert.equal(textOf(after, 'f2b-common-findtime'), '90 Minuten');
  assert.equal(textOf(after, 'f2b-common-bantime'), '36 Stunden');
  assert.match(textOf(after, 'f2b-common-signins'), /2 falsche Anmeldungen/);
  assert.equal(textOf(after, 'f2b-jail-custom-bantime'), '180 Tage', 'custom keeps its own value');
  assert.equal(textOf(after, 'f2b-jail-dovecot-bantime'), '36 Stunden');
  assert.match(after, /data-testid="f2b-reset-form"/);
  // the reset form points to the sentence under the field instead of repeating it
  assert.match(textOf(after, 'f2b-reset-current'), /Auch das Zurücksetzen ändert die Sperrdauer/, 'restoring changes the ban time too');
  // two matches are one sign-in: the verb follows the number too
  await save(root, { maxRetry: '2' });
  const one = await (await root.get(PAGE)).text();
  assert.match(textOf(one, 'f2b-common-signins'), /^Das ist eine falsche Anmeldung:/);
  assert.match(textOf(one, 'f2b-signins-hint'), /Das ist eine falsche Anmeldung:/);
  assert.match(textOf(after, 'f2b-common-signins'), /^Das sind 2 falsche Anmeldungen:/);
  root.cookies.set('lang', 'en');
  const en = await (await root.get(PAGE)).text();
  assert.match(textOf(en, 'f2b-common-signins'), /^That is one failed sign-in:/);
});

test('a value outside the limits re-renders with the field message and calls nothing', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const cases: Array<[Record<string, string>, string[]]> = [
    [{ maxRetry: '1' }, ['maxRetry']],
    [{ maxRetry: '101', findTime: '9', findUnit: 'minutes' }, ['maxRetry', 'findTime']],
    [{ findTime: '31', banTime: '366' }, ['findTime', 'banTime']],
    [{ banTime: '9', banUnit: 'minutes' }, ['banTime']],
    [{ maxRetry: 'sechs', findTime: '1.5', banTime: '-3' }, ['maxRetry', 'findTime', 'banTime']],
    [{ findUnit: 'weeks', banUnit: 'seconds' }, ['findTime', 'banTime']],
    [{ maxRetry: '' }, ['maxRetry']],
  ];
  for (const [form, fields] of cases) {
    const res = await save(root, form);
    const body = await res.text();
    assert.equal(res.status, 400, JSON.stringify(form));
    for (const f of ['maxRetry', 'findTime', 'banTime']) {
      assert.equal(new RegExp(`data-testid="f2b-error-${f}"`).test(body), fields.includes(f), `${JSON.stringify(form)}: ${f}`);
    }
    if (form.maxRetry !== undefined) assert.ok(body.includes(`value="${form.maxRetry.trim()}"`), 'the typed value stays');
  }
  assert.equal(a.fake.callsOf('fail2ban.settings.set').length, 0);
  assert.equal(a.fake.writeCalls().length, 0);
  const body = await (await save(root, { maxRetry: '1' })).text();
  assert.match(textOf(body, 'f2b-error-maxRetry'), /2 bis 100/);
});

test('READ_ONLY: no form, and a POST shows the read-only message; WORKER_UNREACHABLE shows its message', async () => {
  const ro = await app({ readOnly: true });
  const root = await ro.signIn('root@ops.test');
  const page = await (await root.get(PAGE)).text();
  assert.match(page, /data-testid="readonly-banner"/);
  assert.doesNotMatch(page, /data-testid="f2b-settings-form"|data-testid="f2b-reset-form"/);
  const csrf = await root.csrf('/admin');
  const res = await root.post(PAGE, { _csrf: csrf, maxRetry: '6', findTime: '7', findUnit: 'days', banTime: '7', banUnit: 'days' });
  assert.equal(res.status, 423);
  assert.match(await res.text(), /data-testid="worker-error-READ_ONLY"/);

  const a = await app();
  const admin = await a.signIn('root@ops.test');
  a.fake.failNext('fail2ban.settings.get', 'unreachable');
  const down = await admin.get(PAGE);
  assert.equal(down.status, 503);
  assert.match(await down.text(), /data-testid="worker-error-WORKER_UNREACHABLE"/);
  a.fake.failNext('fail2ban.settings.set', 'unreachable');
  const failed = await save(admin, { maxRetry: '8' });
  assert.equal(failed.status, 503);
  const fb = await failed.text();
  assert.match(fb, /data-testid="worker-error-WORKER_UNREACHABLE"/);
  assert.match(fb, /name="maxRetry" value="8"/, 'what was typed stays');
});

test('a jail that did not take the value at run time is named in a warning', async () => {
  const a = await app();
  a.fake.state.f2b.stuck = ['postfix'];
  const root = await a.signIn('root@ops.test');
  await save(root, { maxRetry: '4' });
  const body = await (await root.get(PAGE)).text();
  assert.match(textOf(body, 'f2b-jail-unsync-postfix'), /postfix/);
  assert.doesNotMatch(body, /data-testid="f2b-jail-unsync-dovecot"/);
  assert.match(body, /data-testid="f2b-unsync-banner"/);
});

test('reset restores the image values; each change has one audit entry with old and new values', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  await save(root, { maxRetry: '3', findTime: '1', findUnit: 'days' });
  const reset = await root.submit(PAGE, `${PAGE}/reset`, {});
  assert.equal(reset.status, 303);
  assert.equal(a.fake.callsOf('fail2ban.settings.reset').length, 1);
  const body = await (await root.get(PAGE)).text();
  assert.match(body, /data-testid="flash-f2b-reset"/);
  assert.equal(textOf(body, 'f2b-common-maxretry'), '6 Treffer');
  const rows = a.deps.db.prepare("SELECT action, outcome, detail, target FROM audit WHERE action LIKE 'fail2ban.thresholds%' ORDER BY id").all();
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { action: 'fail2ban.thresholds_set', outcome: 'ok', detail: '6/604800/604800>3/86400/604800', target: 'fail2ban' },
      { action: 'fail2ban.thresholds_reset', outcome: 'ok', detail: '3/86400/604800>6/604800/604800', target: 'fail2ban' },
    ],
  );
  const log = await (await root.get('/admin/audit')).text();
  assert.match(log, /Fail2ban-Schwellen geändert/);
  assert.match(log, /Vorher[\s\S]*6 Treffer, Zeitraum 7 Tage, Sperrdauer 7 Tage[\s\S]*Nachher[\s\S]*3 Treffer, Zeitraum 1 Tag, Sperrdauer 7 Tage/);
  assert.match(log, /Fail2ban-Schwellen zurückgesetzt/);
});

test('a domain admin gets 403 on the page and both forms, and the worker is never asked', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const csrf = await anna.csrf('/admin');
  for (const [method, path] of [['GET', PAGE], ['POST', PAGE], ['POST', `${PAGE}/reset`]] as const) {
    const res = method === 'GET' ? await anna.get(path) : await anna.post(path, { _csrf: csrf, maxRetry: '6', findTime: '7', findUnit: 'days', banTime: '7', banUnit: 'days' });
    assert.equal(res.status, 403, `${method} ${path}`);
    await res.text();
  }
  assert.equal(a.fake.calls.filter((c) => c.task.startsWith('fail2ban.settings')).length, 0);
});

test('a failed save keeps the requested values in the audit log, and the old ones when they were read', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  a.fake.failNext('fail2ban.settings.set', 'unreachable');
  await save(root, { maxRetry: '4', findTime: '90', findUnit: 'minutes', banTime: '36', banUnit: 'hours' });
  a.fake.failNext('fail2ban.settings.set', { code: 'COMMAND_FAILED', message: 'fail2ban-client failed', details: { applied: 'unknown' } });
  await save(root, { maxRetry: '5' });
  // the page is loaded first; the read of the old values in the POST fails
  const token = await root.csrf(PAGE);
  a.fake.failNext('fail2ban.settings.get', 'unreachable');
  await root.post(PAGE, { _csrf: token, maxRetry: '8', findTime: '7', findUnit: 'days', banTime: '7', banUnit: 'days' });
  a.fake.failNext('fail2ban.settings.reset', 'unreachable');
  await root.submit(PAGE, `${PAGE}/reset`, {});
  await save(root, { maxRetry: '1' });
  const rows = a.deps.db.prepare("SELECT action, outcome, detail FROM audit WHERE action LIKE 'fail2ban.thresholds%' ORDER BY id").all();
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { action: 'fail2ban.thresholds_set', outcome: 'failed', detail: 'WORKER_UNREACHABLE:6/604800/604800>4/5400/129600' },
      { action: 'fail2ban.thresholds_set', outcome: 'failed', detail: 'COMMAND_FAILED:6/604800/604800>5/604800/604800' },
      { action: 'fail2ban.thresholds_set', outcome: 'failed', detail: 'WORKER_UNREACHABLE:->8/604800/604800' },
      { action: 'fail2ban.thresholds_reset', outcome: 'failed', detail: 'WORKER_UNREACHABLE:6/604800/604800>6/604800/604800' },
      { action: 'fail2ban.thresholds_set', outcome: 'refused', detail: 'thresholds' },
    ],
  );
  const log = await (await root.get('/admin/audit?action=fail2ban.thresholds_set')).text();
  assert.match(log, /Grund[\s\S]*Mailserver-Dienst hat nicht geantwortet[\s\S]*Vorher[\s\S]*6 Treffer, Zeitraum 7 Tage, Sperrdauer 7 Tage[\s\S]*Angefragt[\s\S]*4 Treffer, Zeitraum 90 Minuten, Sperrdauer 36 Stunden/);
  assert.match(log, /Grund[\s\S]*der Mailserver hat es nicht ausgeführt[\s\S]*Angefragt[\s\S]*5 Treffer/);
  assert.match(log, /Angefragt[\s\S]*8 Treffer/);
  root.cookies.set('lang', 'en');
  assert.match(await (await root.get('/admin/audit?action=fail2ban.thresholds_set')).text(), /Requested[\s\S]*4 matches/);
});

test('customized, with a jail of its own values, the sentence about the ban time stands once; the reset form points to it', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  assert.equal((await save(root, { maxRetry: '4', banTime: '3', banUnit: 'days' })).status, 303);
  for (const lang of ['de', 'en']) {
    root.cookies.set('lang', lang);
    const body = await (await root.get(PAGE)).text();
    assert.match(body, /data-testid="f2b-jail-own-custom"/, 'a jail with its own value');
    assert.match(body, /data-testid="f2b-reset-form"/, 'customized');
    const sentence = lang === 'de' ? 'Eine geänderte Sperrdauer gilt sofort auch für laufende Sperren' : 'A changed ban duration applies at once to current bans';
    assert.equal(body.split(sentence).length - 1, 1, `${lang}: once`);
    assert.match(textOf(body, 'f2b-bantime-current'), new RegExp(sentence));
    assert.match(
      textOf(body, 'f2b-reset-current'),
      lang === 'de' ? /^Auch das Zurücksetzen ändert die Sperrdauer, mit derselben Folge für laufende Sperren wie oben\.$/ : /^Restoring changes the ban duration too, with the same effect on current bans as above\.$/,
    );
  }
});
