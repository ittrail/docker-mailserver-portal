import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The portal's own version, from its package.json. The file sits two levels above this
 * module both in the build (dist/src/version.js) and in the image
 * (/app/packages/portal/dist/src/version.js next to /app/packages/portal/package.json).
 */
function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version) ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const PORTAL_VERSION = readVersion();
