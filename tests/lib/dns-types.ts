/** The zone model the DNS stand-in serves and the tests set (shared by both sides). */
export interface RecordSet {
  A?: string[];
  AAAA?: string[];
  MX?: Array<{ priority: number; host: string }>;
  /** Each record is one string (split into 255-byte chunks on the wire) or explicit chunks. */
  TXT?: Array<string | string[]>;
  CNAME?: string;
  NS?: string[];
}

/**
 * Owner names: `@` is the zone apex; a name ending in `.` is absolute; anything else is
 * relative to the zone (`_dmarc`, `mail._domainkey`).
 */
export type ZoneRecords = Record<string, RecordSet>;

export function absoluteName(zone: string, owner: string): string {
  const z = zone.toLowerCase().replace(/\.$/, '');
  if (owner === '@' || owner === '') return z;
  if (owner.endsWith('.')) return owner.slice(0, -1).toLowerCase();
  return `${owner.toLowerCase()}.${z}`;
}
