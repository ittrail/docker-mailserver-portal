/** v0.3: the new audit details read as plain words in both languages. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditActionName, describeAudit, type AuditPart } from '../../src/pages/audit-text.js';

const asText = (parts: AuditPart[] | null) => (parts === null ? null : parts.map((p) => `${p.label}: ${p.value}`));
const de = (action: string, outcome: string, detail: string | null) => asText(describeAudit('de', { action, outcome, detail }));
const en = (action: string, outcome: string, detail: string | null) => asText(describeAudit('en', { action, outcome, detail }));

test('v0.3 admin.signin names the way it took', () => {
  assert.deepEqual(de('admin.signin', 'ok', 'service'), ['Weg: Anmeldedienst']);
  assert.deepEqual(en('admin.signin', 'ok', 'service'), ['Way: sign-in service']);
  assert.deepEqual(de('admin.signin', 'ok', 'mailbox'), ['Weg: Postfach-Passwort']);
  assert.deepEqual(en('admin.signin', 'ok', 'mailbox'), ['Way: mailbox password']);
  assert.equal(de('admin.signin', 'ok', 'other'), null, 'an unknown way is shown raw');
});

test('v0.3 mailbox.quota_set and mailbox.quota_remove read as before and after, in both languages', () => {
  const GiB = 1024 ** 3;
  assert.deepEqual(de('mailbox.quota_set', 'ok', `none>${5 * GiB}`), ['Vorher: keine Grenze', 'Nachher: 5 GB']);
  assert.deepEqual(en('mailbox.quota_set', 'ok', `${GiB}>${512 * 1024 * 1024}`), ['Before: 1 GB', 'After: 512 MB']);
  assert.deepEqual(de('mailbox.quota_remove', 'ok', `${5 * GiB}>none`), ['Vorher: 5 GB', 'Nachher: keine Grenze']);
  assert.deepEqual(en('mailbox.quota_remove', 'ok', `${5 * GiB}>${2 * GiB}`), ['Before: 5 GB', 'After: 2 GB']);
  assert.equal(de('mailbox.quota_set', 'ok', 'garbage'), null);
});

test('v0.3 quota refusals and failures read as reasons; a change that may have been written keeps what was asked', () => {
  const GiB = 1024 ** 3;
  const cases: Array<[string, string, string]> = [
    ['budget', 'Grund: über dem Speicher-Budget der Domain', 'Reason: over the storage budget of the domain'],
    ['usage', 'Grund: kleiner als das, was das Postfach belegt', 'Reason: smaller than what the mailbox holds'],
    ['quota_required', 'Grund: in einer Domain mit Budget braucht jedes Postfach eine Quota', 'Reason: in a domain with a budget every mailbox needs a quota'],
    ['quota_off', 'Grund: der Mailserver läuft ohne Quota', 'Reason: the mailserver runs without quotas'],
    ['deactivated', 'Grund: Postfach ist deaktiviert', 'Reason: the mailbox is deactivated'],
    ['size_too_small', 'Grund: Größe zu klein', 'Reason: size too small'],
    ['size_too_large', 'Grund: Größe zu groß', 'Reason: size too large'],
    ['size_empty', 'Grund: keine Größe angegeben', 'Reason: no size given'],
    ['size_not_a_number', 'Grund: Größe ist keine Zahl', 'Reason: the size is not a number'],
    ['size_not_whole_mb', 'Grund: Größe nicht in ganzen MB', 'Reason: size not in whole MB'],
    ['size_ambiguous', 'Grund: Größe nicht eindeutig (Tausenderpunkt oder Bruchteil?)', 'Reason: size ambiguous (thousands separator or fraction?)'],
    ['size_unit', 'Grund: ungültige Einheit', 'Reason: invalid unit'],
  ];
  for (const [detail, d, e] of cases) {
    assert.deepEqual(de('mailbox.quota_set', 'refused', detail), [d], `${detail} de`);
    assert.deepEqual(en('mailbox.quota_set', 'failed', detail), [e], `${detail} en`);
  }
  assert.deepEqual(de('mailbox.quota_set', 'failed', `WORKER_UNREACHABLE:none>${GiB}`), ['Grund: Mailserver-Dienst hat nicht geantwortet', 'Vorher: keine Grenze', 'Angefragt: 1 GB']);
  assert.deepEqual(en('mailbox.quota_remove', 'failed', `COMMAND_FAILED:${GiB}>none`), ['Reason: the mailserver did not carry it out', 'Before: 1 GB', 'Requested: no limit']);
});

test('v0.3 domain.budget_set reads as before and after, "kein Budget" for none', () => {
  const GiB = 1024 ** 3;
  assert.deepEqual(de('domain.budget_set', 'ok', `none>${50 * GiB}`), ['Vorher: kein Budget', 'Nachher: 50 GB']);
  assert.deepEqual(en('domain.budget_set', 'ok', `${50 * GiB}>none`), ['Before: 50 GB', 'After: no budget']);
  assert.deepEqual(de('domain.budget_set', 'refused', 'size_too_small'), ['Grund: Größe zu klein']);
});

test('v0.3 the mailbox-password sign-in in the Protokoll: the way, the reason of a refusal, releases and their end, the start-up cleanup', () => {
  assert.deepEqual(de('admin.signin', 'ok', 'mailbox'), ['Weg: Postfach-Passwort']);
  assert.deepEqual(de('admin.signin', 'failed', 'mailbox:password'), ['Weg: Postfach-Passwort', 'Grund: Passwort falsch, Adresse unbekannt oder Postfach deaktiviert']);
  assert.deepEqual(de('admin.signin', 'refused', 'mailbox:not_released'), ['Weg: Postfach-Passwort', 'Grund: diese Anmeldung ist für die Adresse nicht freigegeben']);
  assert.deepEqual(en('admin.signin', 'refused', 'mailbox:limit_address'), ['Way: mailbox password', 'Reason: too many attempts for this mailbox']);
  assert.deepEqual(de('admin.mailbox_signin_grant', 'ok', 'new_password'), ['Passwort: neu gesetzt']);
  assert.deepEqual(en('admin.mailbox_signin_grant', 'ok', 'keep_password'), ['Password: kept']);
  assert.deepEqual(de('admin.mailbox_signin_grant', 'refused', 'no_mailbox'), ['Grund: kein Postfach auf diesem Server']);
  assert.deepEqual(de('admin.mailbox_signin_revoke', 'ok', 'role_added'), ['Grund: eine neue Rolle']);
  assert.deepEqual(en('admin.mailbox_signin_revoke', 'ok', 'manual'), ['Reason: taken back by a server admin']);
  assert.deepEqual(de('admin.bootstrap_cleanup', 'ok', 'links=1,sessions=2,recovery=1'), ['Links verfallen: 1', 'Sitzungen beendet: 2', 'Zweitadresse entfernt: ja']);
  assert.deepEqual(de('mailbox.reset_request', 'not_sent', 'blocked'), ['Grund: Anmeldung mit dem Postfach-Passwort freigegeben, darum kein Link']);
  for (const action of ['admin.mailbox_signin_grant', 'admin.mailbox_signin_revoke', 'admin.bootstrap_cleanup']) {
    assert.ok(auditActionName('de', action), action);
    assert.ok(auditActionName('en', action), action);
  }
});
