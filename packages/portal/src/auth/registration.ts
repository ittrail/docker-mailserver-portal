import type { AppRegistration } from '@saas-stack/oidc';
import type { Config } from '../config.js';
import { appTitle } from '../i18n/index.js';

/**
 * What the portal declares about itself to the sign-in stack on every start.
 * Built from the same configuration the routes use, so the declared callback and
 * the used callback cannot disagree. Only what the app alone owns: no billing, no
 * realm-wide settings.
 */
export function declaration(config: Config): AppRegistration {
  return {
    appId: config.appId,
    displayName: appTitle('de', config),
    domain: new URL(config.publicUrl).host,
    auth: {
      redirectUris: [`${config.publicUrl}/admin/callback`],
      webOrigins: [config.publicUrl],
      postLogoutRedirectUris: [`${config.publicUrl}/`],
      initiateLoginUri: `${config.publicUrl}/admin/login`,
    },
    email: { brandName: appTitle('de', config) },
  };
}
