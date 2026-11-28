/**
 * @mailadmin/contract — the binding interface between mailadmin-portal and
 * mailadmin-worker. Both import this package and nothing else from each other.
 *
 * Changes to this package go through the project lead, not through one component's
 * developer: a field renamed here is renamed for both sides at once or not at all.
 */
export * from './errors.js';
export * from './actor.js';
export * from './tasks.js';
export * from './validate.js';
export * from './scope.js';

/**
 * 1.1.0 (2026-11-25): `MailboxInfo.redirectedTo`, `AliasInfo.loginPasswordOf` (both
 * optional in the type, always set by the worker); `BanInfo.matches` documented as
 * joined and without the password fingerprint.
 *
 * 1.2.0 (2026-11-27): fail2ban thresholds (`fail2ban.settings.get`, `.set`, `.reset`,
 * `Fail2banSettings`, `isValidThresholds`, limits `F2B_*`); signing Apple profiles
 * (`profile.sign`, `isSignableProfile`, `PROFILE_MAX_BYTES`) and
 * `WorkerStatus.mailserver.signing`, which the worker always sets. 28 tasks.
 *
 * 1.3.0 (2026-11-28): mailbox quotas. New task `mailbox.setQuota`; `mailbox.create` takes
 * `quotaBytes` and `budgetBytes`; the quota rules above `TaskMap`; `QuotaSource`,
 * `MailserverQuota`; `MailboxInfo.quotaBytes` now also for deactivated mailboxes, plus
 * `MailboxInfo.quotaSource`, `DomainInfo.quotaAssignedBytes` and `.unlimitedMailboxes`,
 * `TrashItem.quotaBytes`, `WorkerStatus.mailserver.quota` (all optional in the type, always
 * set by the worker); `isValidQuotaBytes`, `isValidBudgetBytes`, limits `QUOTA_*` and
 * `BUDGET_*`; new `details.conflict` values. 29 tasks.
 */
export const CONTRACT_VERSION = '1.3.0';
