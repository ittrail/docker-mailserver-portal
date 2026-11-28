/**
 * Every action code the portal writes into the audit trail has a
 * readable name in both languages, and its detail reads as labelled plain language.
 * The codes are found in the source itself, so a new one without a name fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { ERROR_CODES } from '@mailadmin/contract';
import { dictionaryKeys, LANGS } from '../../src/i18n/index.js';
import { AUDIT_ACTIONS } from '../../src/db/audit.js';
import { auditActionName, describeAudit, type AuditPart } from '../../src/pages/audit-text.js';

const SRC = path.resolve(__dirname, '../../../src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith('.ts') ? [full] : [];
  });
}

const parsed = sourceFiles(SRC).map((file) => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true));

/** The expression under `x satisfies T`, `x as T` and parentheses. */
function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isSatisfiesExpression(e) || ts.isAsExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

/** `const NAME = 'literal'` anywhere in src. */
const constants = new Map<string, string>();
for (const sf of parsed) {
  const visit = (node: ts.Node): void => {
    const init = ts.isVariableDeclaration(node) && node.initializer ? unwrap(node.initializer) : undefined;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && init && ts.isStringLiteral(init)) {
      const list = node.parent;
      if (ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0) constants.set(node.name.text, init.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/** The functions that write an entry, and where their action goes. */
const WRITERS: Record<string, { arg: number } | { property: 'action'; arg: number }> = {
  audit: { property: 'action', arg: 2 },
  audited: { arg: 2 },
  unbanAs: { arg: 2 },
};

function calleeName(call: ts.CallExpression): string | null {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return null;
}

/** A parameter of the enclosing writer function itself: its callers are scanned instead. */
function isWriterParameter(id: ts.Identifier): boolean {
  for (let n: ts.Node | undefined = id.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name && Object.hasOwn(WRITERS, n.name.text)) return n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === id.text);
  }
  return false;
}

interface Scan {
  codes: Set<string>;
  problems: string[];
}

function scanActions(): Scan {
  const codes = new Set<string>();
  const problems: string[] = [];
  const where = (n: ts.Node) => `${path.relative(SRC, n.getSourceFile().fileName)}:${n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  const take = (raw: ts.Expression | undefined, at: ts.Node) => {
    if (!raw) return problems.push(`${where(at)}: no action`);
    const expr = unwrap(raw);
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return codes.add(expr.text);
    if (ts.isIdentifier(expr)) {
      if (constants.has(expr.text)) return codes.add(constants.get(expr.text)!);
      if (isWriterParameter(expr)) return;
    }
    return problems.push(`${where(at)}: the action is not a literal or a constant (${expr.getText()})`);
  };
  for (const sf of parsed) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        const w = name && Object.hasOwn(WRITERS, name) ? WRITERS[name] : undefined;
        if (w) {
          const arg = node.arguments[w.arg];
          if ('property' in w) {
            if (arg && ts.isObjectLiteralExpression(arg)) {
              const prop = arg.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === 'action');
              if (prop && ts.isPropertyAssignment(prop)) take(prop.initializer, prop);
              else if (prop && ts.isShorthandPropertyAssignment(prop)) take(prop.name, prop);
              // a spread of an entry built elsewhere (audited's own `entry`) carries the writer's parameter
              else if (!arg.properties.some((p) => ts.isSpreadAssignment(p))) problems.push(`${where(node)}: audit() without an action`);
            } else if (arg) problems.push(`${where(node)}: audit() with an entry that is not an object literal`);
          } else take(arg, node);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { codes, problems };
}

test('every action code written in src is in the registry, and the registry holds nothing else', () => {
  const { codes, problems } = scanActions();
  assert.deepEqual(problems, []);
  assert.ok(codes.size >= 30, `found ${codes.size} codes`);
  assert.deepEqual([...codes].sort(), [...AUDIT_ACTIONS].sort());
});

test('every action code has a readable name in German and English, distinct within each language', () => {
  for (const lang of LANGS) {
    const keys = new Set(dictionaryKeys(lang));
    const names = new Map<string, string>();
    for (const code of AUDIT_ACTIONS) {
      assert.ok(keys.has(`audit.action.${code}`), `${lang}: no audit.action.${code}`);
      const name = auditActionName(lang, code)!;
      assert.notEqual(name, code);
      assert.ok(!names.has(name), `${lang}: "${name}" names both ${names.get(name)} and ${code}`);
      names.set(name, code);
    }
  }
  // no name for a code that is not written anywhere
  const extra = dictionaryKeys('de').filter((k) => k.startsWith('audit.action.') && !(AUDIT_ACTIONS as readonly string[]).includes(k.slice('audit.action.'.length)));
  assert.deepEqual(extra, []);
  assert.equal(auditActionName('de', 'legacy.thing'), null);
});

/* ---- details ---- */

const asText = (parts: AuditPart[] | null) => (parts === null ? null : parts.map((p) => `${p.label}: ${p.value}`));
const de = (action: string, outcome: string, detail: string | null) => asText(describeAudit('de', { action, outcome, detail }));
const en = (action: string, outcome: string, detail: string | null) => asText(describeAudit('en', { action, outcome, detail }));

test('details: what a successful action recorded, labelled, in both languages', () => {
  const cases: Array<[string, string, string | null, string[], string[]]> = [
    ['admin.server_add', 'ok', 'invited', ['Einladung: per Mail eingeladen'], ['Invitation: invited by mail']],
    ['admin.domain_add', 'ok', 'not_invited', ['Einladung: ohne Einladungsmail'], ['Invitation: no invitation mail']],
    ['admin.signout', 'ok', null, [], []],
    ['alias.add_target', 'ok', 'paul@beta.test', ['Weiterleitung an: paul@beta.test'], ['Forwards to: paul@beta.test']],
    ['dkim.create_pending', 'ok', 'mail2026', ['Selektor: mail2026'], ['Selector: mail2026']],
    ['dkim.switch', 'ok', 'switched', ['Ergebnis: umgeschaltet'], ['Result: switched']],
    ['domain.add', 'ok', 'mail2026', ['Selektor: mail2026'], ['Selector: mail2026']],
    ['domain.limit', 'ok', 'none', ['Limit: kein Limit'], ['Limit: no limit']],
    ['domain.limit', 'ok', '1', ['Limit: 1 Postfach'], ['Limit: 1 mailbox']],
    ['domain.limit', 'ok', '7', ['Limit: 7 Postfächer'], ['Limit: 7 mailboxes']],
    ['fail2ban.unban', 'ok', 'once:dovecot,postfix', ['Art: einmalig entsperrt', 'Jails: dovecot, postfix'], ['Kind: unbanned once', 'Jails: dovecot, postfix']],
    ['fail2ban.unban', 'ok', 'until_restart:-', ['Art: bis zum Neustart nicht sperren', 'Jails: keine, war nicht gesperrt'], ['Kind: not banned until the next restart', 'Jails: none, was not banned']],
    ['fail2ban.ignore_add', 'ok', 'permanent:dovecot', ['Art: dauerhaft nicht sperren', 'Jails: dovecot'], ['Kind: never banned again', 'Jails: dovecot']],
    ['fail2ban.ignore_remove', 'ok', 'runtime', ['Ausnahme: zur Laufzeit'], ['Exception: at run time']],
    ['mailbox.create', 'ok', 'link', ['Erstes Passwort: per Link, die Person setzt es selbst'], ['First password: by link, the person sets it']],
    ['mailbox.create', 'ok', 'password', ['Erstes Passwort: vom Admin gesetzt'], ['First password: set by the admin']],
    ['mailbox.link_create', 'ok', 'sent', ['Link: per Mail verschickt'], ['Link: sent by mail']],
    ['mailbox.link_create', 'ok', 'shown', ['Link: dem Admin angezeigt'], ['Link: shown to the admin']],
    ['mailbox.recovery_set', 'ok', 'p…l@e…e.test', ['Zweitadresse: p…l@e…e.test'], ['Recovery address: p…l@e…e.test']],
    ['mailbox.delete', 'ok', 'tr-20261126-ab12', ['Papierkorb-Eintrag: tr-20261126-ab12'], ['Trash entry: tr-20261126-ab12']],
    ['mailbox.restore', 'ok', 'anna@alpha.test', ['Postfach: anna@alpha.test'], ['Mailbox: anna@alpha.test']],
    ['mailbox.make_sendonly', 'ok', 'a@alpha.test,b@alpha.test', ['Eingehende Mail an: a@alpha.test, b@alpha.test'], ['Incoming mail to: a@alpha.test, b@alpha.test']],
    ['mailbox.reset_request', 'ok', 'sent', ['Ergebnis: Link verschickt'], ['Result: link sent']],
    ['mailbox.password_reset', 'ok', 'reset', ['Link: aus „Passwort vergessen“'], ['Link: from “Forgot password”']],
    ['mailbox.password_reset', 'ok', 'admin_set', ['Link: vom Admin'], ['Link: from an admin']],
    ['mailbox.recovery_confirm', 'ok', 'p…l@e…e.test', ['Zweitadresse: p…l@e…e.test'], ['Recovery address: p…l@e…e.test']],
  ];
  for (const [action, outcome, detail, d, e] of cases) {
    assert.deepEqual(de(action, outcome, detail), d, `${action} ${detail} de`);
    assert.deepEqual(en(action, outcome, detail), e, `${action} ${detail} en`);
  }
});

test('details: why an action was refused or failed', () => {
  const cases: Array<[string, string, string, string, string]> = [
    ['domain.add', 'refused', 'exists', 'Grund: gibt es schon', 'Reason: already exists'],
    ['domain.limit', 'refused', 'limit', 'Grund: ungültiger Wert', 'Reason: invalid value'],
    ['mailbox.create', 'refused', 'limit', 'Grund: Postfach-Limit der Domain erreicht', "Reason: the domain's mailbox limit is reached"],
    ['mailbox.create', 'refused', 'FORBIDDEN_SCOPE', 'Grund: außerhalb der Rechte', 'Reason: outside the rights'],
    ['mailbox.delete', 'failed', 'LIMIT_EXCEEDED', 'Grund: Löschbremse ausgelöst', 'Reason: delete limit reached'],
    ['mailbox.deactivate', 'failed', 'WORKER_UNREACHABLE', 'Grund: Mailserver-Dienst hat nicht geantwortet', 'Reason: the mailserver service did not answer'],
    ['mailbox.create', 'refused', '403', 'Grund: abgelehnt (HTTP 403)', 'Reason: refused (HTTP 403)'],
    ['mailbox.create', 'failed', 'internal', 'Grund: Fehler im Portal', 'Reason: error in the portal'],
    ['dkim.switch', 'refused', 'no_pending', 'Grund: kein neuer Schlüssel vorhanden', 'Reason: there is no new key'],
    ['dkim.switch', 'failed', 'rolled_back', 'Grund: der Mailserver hat zurückgeschaltet', 'Reason: the mailserver switched back'],
    ['mailbox.reset_request', 'not_sent', 'no_recovery', 'Grund: keine Zweitadresse eingetragen', 'Reason: no recovery address'],
    ['mailbox.reset_request', 'not_sent', 'unknown', 'Grund: Postfach unbekannt', 'Reason: unknown mailbox'],
    ['mailbox.login', 'refused', 'limit_ip', 'Grund: zu viele Versuche von dieser IP-Adresse', 'Reason: too many attempts from this IP address'],
    ['mailbox.password_reset', 'unknown', 'COMMAND_FAILED', 'Grund: der Mailserver hat es nicht ausgeführt', 'Reason: the mailserver did not carry it out'],
    ['admin.signin', 'refused', 'email_not_verified', 'Grund: Adresse beim Anmeldedienst nicht bestätigt', 'Reason: address not confirmed at the sign-in service'],
    ['admin.signin', 'failed', 'invalid_state', 'Grund: Anmeldung abgelaufen oder schon benutzt', 'Reason: sign-in expired or already used'],
    ['admin.signin', 'failed', 'token_expired', 'Grund: ungültige Antwort vom Anmeldedienst (token_expired)', 'Reason: invalid answer from the sign-in service (token_expired)'],
  ];
  for (const [action, outcome, detail, d, e] of cases) {
    assert.deepEqual(de(action, outcome, detail), [d], `${action} ${detail} de`);
    assert.deepEqual(en(action, outcome, detail), [e], `${action} ${detail} en`);
  }
  assert.deepEqual(de('dkim.switch', 'refused', 'dns_not_green:dkim_none'), [
    'Grund: DNS-Eintrag des neuen Schlüssels nicht in Ordnung',
    'DNS: Es gibt keinen DKIM-Eintrag unter diesem Namen.',
  ]);
});

test('details: a lost mail reads as kind, recipient, attempts and error', () => {
  assert.deepEqual(de('mail.failed', 'failed', 'kind=admin_link to=p…l@e…e.test attempts=4 error=connection'), [
    'Mail: Link vom Admin',
    'An: p…l@e…e.test',
    'Versuche: 4',
    'Fehler: keine Verbindung',
  ]);
  assert.deepEqual(en('mail.failed', 'failed', 'kind=reset_link to=anna@alpha.test attempts=1 error=smtp-5xx queue=full'), [
    'Mail: reset link',
    'To: anna@alpha.test',
    'Attempts: 1',
    'Error: refused (5xx)',
    'Queue: full, not retried',
  ]);
});

/** Every reason code a flow can record: FlowError codes in src, password rules, the worker's codes. */
function flowErrorCodes(): string[] {
  const out = new Set<string>(['shape', 'is_address', 'common']); // checkNewPassword's reasons, thrown as p.reason
  for (const sf of parsed) {
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && node.expression.getText() === 'FlowError') {
        const code = node.arguments?.[1];
        if (code && ts.isStringLiteral(code)) out.add(code.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...out];
}

test('every reason code a flow can record has a plain-language text', () => {
  const codes = [...flowErrorCodes(), ...ERROR_CODES, 'WORKER_UNREACHABLE', 'internal'];
  assert.ok(codes.length > 30);
  for (const code of codes) {
    for (const lang of LANGS) {
      // limit is only ever recorded by these two, each with its own text
      for (const action of code === 'limit' ? ['domain.limit', 'mailbox.create'] : ['mailbox.create', 'fail2ban.unban', 'admin.server_add']) {
        const parts = describeAudit(lang, { action, outcome: 'refused', detail: code });
        assert.ok(parts && parts.length === 1, `${lang} ${action} ${code}`);
        assert.notEqual(parts[0]!.value, code, `${lang} ${code} has a text`);
      }
    }
  }
});

test('anything unknown falls back to the raw text instead of breaking', () => {
  assert.equal(describeAudit('de', { action: 'legacy.thing', outcome: 'ok', detail: 'x=1' }), null, 'unknown action');
  assert.equal(describeAudit('de', { action: 'mailbox.create', outcome: 'refused', detail: 'NEW_CODE' }), null, 'unknown reason');
  assert.equal(describeAudit('de', { action: 'mailbox.create', outcome: 'ok', detail: 'carrier-pigeon' }), null, 'unknown value');
  assert.equal(describeAudit('de', { action: 'domain.limit', outcome: 'ok', detail: '7 or so' }), null);
  assert.equal(describeAudit('de', { action: 'fail2ban.unban', outcome: 'ok', detail: 'sometimes:dovecot' }), null);
  assert.equal(describeAudit('de', { action: 'mail.failed', outcome: 'failed', detail: 'kind=pigeon to=x attempts=4 error=connection' }), null);
  assert.equal(describeAudit('de', { action: 'mail.failed', outcome: 'failed', detail: 'garbled' }), null);
  assert.equal(describeAudit('de', { action: 'dkim.switch', outcome: 'refused', detail: 'dns_not_green:' }), null);
  assert.deepEqual(describeAudit('de', { action: 'mailbox.login', outcome: 'failed', detail: null }), [], 'nothing recorded, nothing shown');
  assert.deepEqual(describeAudit('de', { action: 'legacy.thing', outcome: 'ok', detail: null }), []);
  for (const detail of ['{n}', '%s', '<b>', 'a'.repeat(5000), '\u0000', 'toString', '__proto__', 'constructor']) {
    for (const action of [...AUDIT_ACTIONS, 'toString', '__proto__']) {
      for (const outcome of ['ok', 'refused', 'failed', 'not_sent', 'unknown', 'error', 'weird']) {
        const parts = describeAudit('en', { action, outcome, detail });
        assert.ok(parts === null || Array.isArray(parts), `${action} ${outcome} ${detail.slice(0, 10)}`);
        for (const p of parts ?? []) assert.doesNotMatch(p.label + p.value, /\{\w+\}|undefined|\[object/);
      }
    }
  }
});
