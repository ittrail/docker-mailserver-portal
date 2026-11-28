import type { RouteSpec } from '../http/routes.js';
import { selfserviceRoutes } from './selfservice.js';
import { adminAuthRoutes } from './admin-auth.js';
import { adminHomeRoutes } from './admin-home.js';
import { adminMailboxRoutes } from './admin-mailboxes.js';
import { adminDomainRoutes } from './admin-domains.js';
import { adminFail2banRoutes } from './admin-fail2ban.js';
import { adminAdminsRoutes } from './admin-admins.js';
import { setupRoutes } from './setup.js';

/** Every page route, in registration order. */
export function allPageRoutes(): RouteSpec[] {
  return [...selfserviceRoutes(), ...setupRoutes(), ...adminAuthRoutes, ...adminHomeRoutes, ...adminDomainRoutes, ...adminMailboxRoutes, ...adminFail2banRoutes, ...adminAdminsRoutes];
}
