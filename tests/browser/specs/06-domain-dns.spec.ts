/**
 * Add a domain and watch its DNS check: red with no zone, green record by record
 * as the DNS stand-in's zone fills in, yellow for the cases the portal rates "works, but…".
 * The DKIM value is the one the portal itself shows for the domain's new key.
 */
import { expect, type Page } from '@playwright/test';
import { freshLocal } from '../../lib/fixtures.js';
import { setZone, SPF_SUGGESTION, type ZoneRecords } from '../../lib/dns.js';
import { callWorker, ok, serverAdmin } from '../../lib/worker.js';
import { adminSignIn, test } from '../helpers.js';

type Check = 'mx' | 'spf' | 'dkim' | 'dmarc';

async function checkNow(page: Page, domain: string): Promise<Record<Check, string>> {
  await page.goto(`/admin/domains/${domain}/dns`);
  await page.getByTestId('dns-check-submit').click();
  await expect(page.getByTestId('flash-dns-checked')).toBeVisible();
  const levels = {} as Record<Check, string>;
  for (const c of ['mx', 'spf', 'dkim', 'dmarc'] as Check[]) {
    const id = await page.getByTestId(`record-${c}`).locator('[data-testid^="level-"]').getAttribute('data-testid');
    levels[c] = (id ?? '').replace(`level-${c}-`, '');
  }
  return levels;
}

test('add a domain → DNS red without a zone → green record by record (DKIM after the switch) → all green; yellow cases', async ({ page }) => {
  const domain = `${freshLocal('dn')}.test`;
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/domains');
  await page.getByTestId('domain-add-name').fill(domain);
  await page.getByTestId('domain-add-submit').click();
  await expect(page.getByTestId('flash-domain-added')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/admin/domains/${domain.replace(/\./g, '\\.')}/dns$`));
  await expect(page.getByTestId('dns-unchecked')).toBeVisible();

  // the key the portal created with the domain, as shown on the page
  const pending = ok(await callWorker('dkim.get', serverAdmin, { domain })).pending;
  expect(pending, 'a pending DKIM key from "add domain"').toBeTruthy();
  await expect(page.getByTestId('record-value-dkim')).toContainText(pending!.dnsValue.slice(0, 40));
  const dkimOwner = `${pending!.selector}._domainkey`;
  const dkimValue = pending!.dnsValue;
  const dmarc = `v=DMARC1; p=quarantine; rua=mailto:postmaster@${domain}`;

  expect(await checkNow(page, domain)).toEqual({ mx: 'red', spf: 'red', dkim: 'red', dmarc: 'red' });

  const zone: ZoneRecords = { '@': { MX: [{ priority: 10, host: 'mx1.example.test' }] } };
  await setZone(domain, zone);
  expect(await checkNow(page, domain)).toEqual({ mx: 'green', spf: 'red', dkim: 'red', dmarc: 'red' });

  zone['@'] = { ...zone['@'], TXT: [SPF_SUGGESTION] };
  await setZone(domain, zone);
  expect(await checkNow(page, domain)).toEqual({ mx: 'green', spf: 'green', dkim: 'red', dmarc: 'red' });

  // DKIM is green only for the ACTIVE key; a new domain's key waits for DNS
  // and is switched like a renewal (until the switch its mail is not signed)
  zone[dkimOwner] = { TXT: [dkimValue] };
  await setZone(domain, zone);
  expect(await checkNow(page, domain), 'published but not switched: still no active key').toEqual({ mx: 'green', spf: 'green', dkim: 'red', dmarc: 'red' });
  await page.goto(`/admin/domains/${domain}/dkim`);
  await page.getByTestId('dkim-switch-submit').click();
  await expect(page.getByTestId('flash-switched')).toBeVisible();
  await expect(page.getByTestId('dkim-active')).toContainText(pending!.selector);
  expect(await checkNow(page, domain)).toEqual({ mx: 'green', spf: 'green', dkim: 'green', dmarc: 'red' });

  zone._dmarc = { TXT: [dmarc] };
  await setZone(domain, zone);
  expect(await checkNow(page, domain)).toEqual({ mx: 'green', spf: 'green', dkim: 'green', dmarc: 'green' });
  await expect(page.getByTestId(`dns-light-${domain}-green`)).toBeVisible();

  // yellow: a second MX that is not ours, SPF with ?all, DMARC without a report address
  await setZone(domain, {
    '@': { MX: [{ priority: 10, host: 'mx1.example.test' }, { priority: 20, host: 'backup-mx.elsewhere.test' }], TXT: ['v=spf1 include:mx1.example.test ?all'] },
    [dkimOwner]: { TXT: [dkimValue] },
    _dmarc: { TXT: ['v=DMARC1; p=none'] },
  });
  expect(await checkNow(page, domain)).toEqual({ mx: 'yellow', spf: 'yellow', dkim: 'green', dmarc: 'yellow' });
  await expect(page.getByTestId(`dns-light-${domain}-yellow`)).toBeVisible();

  // MX elsewhere: red, and the page says the mail of this domain does not run here
  await setZone(domain, { '@': { MX: [{ priority: 10, host: 'mx.elsewhere.test' }] } });
  const elsewhere = await checkNow(page, domain);
  expect(elsewhere.mx).toBe('red');
  await expect(page.getByTestId('dns-not-here')).toBeVisible();

  // the overview lists it with no mailbox and the last check's light ("mail does not run here");
  // not as portal-only: its DKIM key is on the mailserver, so both sides know it
  await page.goto('/admin/domains');
  await expect(page.getByTestId(`domain-row-${domain}`)).toBeVisible();
  await expect(page.getByTestId(`dns-light-${domain}-info`)).toBeVisible();
  await expect(page.getByTestId(`domain-portal-only-${domain}`)).toHaveCount(0);
});
