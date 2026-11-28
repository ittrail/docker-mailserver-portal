/**
 * A small HTTP client with its own cookie jar, for walking redirects across origins the
 * way a browser does (portal ↔ sign-in stand-in). TLS is verified against the test CA
 * (NODE_EXTRA_CA_CERTS in the runner).
 */
export interface Res {
  status: number;
  url: string;
  headers: Headers;
  body: string;
  /** Every URL visited, the final one last. */
  chain: string[];
}

interface Cookie {
  name: string;
  value: string;
  host: string;
  path: string;
}

export class CookieJar {
  private cookies: Cookie[] = [];

  store(url: string, setCookies: string[]): void {
    const u = new URL(url);
    for (const sc of setCookies) {
      const [pair = '', ...attrs] = sc.split(';').map((s) => s.trim());
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const attr = new Map(attrs.map((a) => [a.split('=')[0]?.toLowerCase() ?? '', a.split('=').slice(1).join('=')]));
      const path = attr.get('path') || '/';
      this.cookies = this.cookies.filter((c) => !(c.name === name && c.host === u.hostname && c.path === path));
      const maxAge = attr.get('max-age');
      const expires = attr.get('expires');
      const expired = (maxAge !== undefined && Number(maxAge) <= 0) || (expires !== undefined && Date.parse(expires) < Date.now());
      if (!expired) this.cookies.push({ name, value, host: u.hostname, path });
    }
  }

  header(url: string): string {
    const u = new URL(url);
    return this.cookies
      .filter((c) => c.host === u.hostname && u.pathname.startsWith(c.path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }

  get(host: string, name: string): string | undefined {
    return this.cookies.find((c) => c.host === host && c.name === name)?.value;
  }

  clear(): void {
    this.cookies = [];
  }
}

export class HttpClient {
  readonly jar = new CookieJar();

  constructor(readonly base: string) {}

  resolve(pathOrUrl: string): string {
    return new URL(pathOrUrl, this.base).toString();
  }

  /** One request, no redirect following. */
  async raw(method: string, pathOrUrl: string, opts: { body?: string; headers?: Record<string, string> } = {}): Promise<Res> {
    const url = this.resolve(pathOrUrl);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const cookie = this.jar.header(url);
    if (cookie) headers.cookie = cookie;
    const res = await fetch(url, { method, headers, body: opts.body, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    this.jar.store(url, res.headers.getSetCookie());
    return { status: res.status, url, headers: res.headers, body: await res.text(), chain: [url] };
  }

  /** One request, no redirect following, the body as bytes (a download: a profile, a signature). */
  async rawBytes(method: string, pathOrUrl: string, opts: { body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; headers: Headers; bytes: Buffer }> {
    const url = this.resolve(pathOrUrl);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const cookie = this.jar.header(url);
    if (cookie) headers.cookie = cookie;
    const res = await fetch(url, { method, headers, body: opts.body, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    this.jar.store(url, res.headers.getSetCookie());
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  }

  /** Follows redirects (303/302/301 → GET; 307/308 keep method and body), at most 15. */
  async request(method: string, pathOrUrl: string, opts: { body?: string; headers?: Record<string, string> } = {}): Promise<Res> {
    const chain: string[] = [];
    let cur = await this.raw(method, pathOrUrl, opts);
    chain.push(cur.url);
    for (let i = 0; i < 15 && cur.status >= 300 && cur.status < 400 && cur.headers.get('location'); i++) {
      const next = new URL(cur.headers.get('location') ?? '', cur.url).toString();
      const keep = cur.status === 307 || cur.status === 308;
      cur = await this.raw(keep ? method : 'GET', next, keep ? opts : {});
      chain.push(cur.url);
    }
    return { ...cur, chain };
  }

  get(pathOrUrl: string): Promise<Res> {
    return this.request('GET', pathOrUrl);
  }

  /** POST a form the way a browser does from one of the site's own pages (with `Origin`). */
  postForm(pathOrUrl: string, form: Record<string, string>, opts: { headers?: Record<string, string>; follow?: boolean } = {}): Promise<Res> {
    const init = {
      body: new URLSearchParams(form).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(this.base).origin, ...(opts.headers ?? {}) },
    };
    return opts.follow === false ? this.raw('POST', pathOrUrl, init) : this.request('POST', pathOrUrl, init);
  }
}

/** Value of the first `<input name="_csrf" value="…">` in a page. */
export function csrfFrom(html: string): string | null {
  const tag = /<input\b[^>]*\bname=["']_csrf["'][^>]*>/i.exec(html)?.[0];
  return tag ? (/\bvalue=["']([^"']*)["']/i.exec(tag)?.[1] ?? null) : null;
}

/** Decode the few entities the portal's templates produce in attribute values. */
export function unescapeHtml(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
}
