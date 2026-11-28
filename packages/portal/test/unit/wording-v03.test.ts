/**
 * v0.3 Global Constraints: a mail that does not fit a full mailbox is "refused or returned
 * to the sender" (F17). No text says it is always refused at the door, none says mail is lost.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dictionaryKeys, LANGS, t } from '../../src/i18n/index.js';

const FULL_TEXTS = ['quota.hint.full', 'mbox.usage.hint'];

test('v0.3 wording: the texts about a full mailbox say "refused or returned to the sender", in both languages', () => {
  for (const key of FULL_TEXTS) {
    assert.match(t('de', key), /abgewiesen oder an den Absender zurückgeschickt/, `de ${key}`);
    assert.match(t('en', key), /refused or returned to the sender/, `en ${key}`);
    assert.match(t('de', key), /zwei Warn-Mails/, `de ${key}`);
    assert.match(t('en', key), /two warning mails/, `en ${key}`);
  }
});

test('v0.3 wording: no text says mail is lost or always refused at the door', () => {
  for (const lang of LANGS) {
    for (const key of dictionaryKeys(lang)) {
      const text = t(lang, key);
      assert.doesNotMatch(text, /verloren|geht verloren|\blost\b|immer abgewiesen|always refused|refused at the door/i, `${lang} ${key}: ${text}`);
    }
  }
});
