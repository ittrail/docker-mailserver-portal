/** `npm run routes`: the route manifest (method, path pattern, minimum role, params, CSRF) as JSON. */
import { routeManifest } from '../app.js';

process.stdout.write(JSON.stringify(routeManifest(), null, 2) + '\n');
