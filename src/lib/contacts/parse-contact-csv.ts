/**
 * CSV parsing for the contacts import modal. Shared + unit-tested so
 * tag-column handling stays aligned with phone/name/email/company.
 */

import type { ConsentPatchResult } from '@/lib/contacts/consent';

export interface ParsedContactRow {
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  /** Tag names from the optional `tags` column (comma/semicolon separated). */
  tagNames: string[];
  /** Validated consent fields, present when CSV includes consent columns. */
  consent?: ConsentPatchResult;
}

/**
 * Validate optional CSV consent columns (`consent_status`, `consent_at`,
 * `consent_source`, `consent_evidence`).
 *
 * - Never infers opt-in from phone, referral_source, or arbitrary columns.
 * - `'opted_in'` requires BOTH a valid `consent_at` timestamp AND a
 *   non-empty `consent_source`; incomplete or invalid records fall back
 *   to `'unknown'`.
 */
export function parseCsvConsent(input: {
  status?: string;
  at?: string;
  source?: string;
  evidence?: string;
  now?: Date;
}): ConsentPatchResult {
  const rawStatus = input.status?.trim().toLowerCase() ?? '';
  const source = input.source?.trim() || null;
  const evidence = input.evidence?.trim() || null;
  const rawAt = input.at?.trim() ?? '';
  const parsedAtMs = rawAt ? Date.parse(rawAt) : Number.NaN;
  const validAt = !Number.isNaN(parsedAtMs)
    ? new Date(parsedAtMs).toISOString()
    : null;

  if (rawStatus === 'opted_in') {
    if (!validAt || !source) {
      return {
        consent_status: 'unknown',
        consent_at: null,
        consent_source: null,
        consent_evidence: null,
        opted_out_at: null,
      };
    }
    return {
      consent_status: 'opted_in',
      consent_at: validAt,
      consent_source: source,
      consent_evidence: evidence,
      opted_out_at: null,
    };
  }

  if (rawStatus === 'opted_out') {
    return {
      consent_status: 'opted_out',
      consent_at: null,
      consent_source: source,
      consent_evidence: evidence,
      opted_out_at: validAt ?? (input.now ?? new Date()).toISOString(),
    };
  }

  return {
    consent_status: 'unknown',
    consent_at: null,
    consent_source: null,
    consent_evidence: null,
    opted_out_at: null,
  };
}

/** Split a CSV cell into unique tag names (case-insensitive de-dupe). */
export function parseTagCell(value: string | undefined): string[] {
  if (!value?.trim()) return [];

  const seen = new Set<string>();
  const names: string[] = [];

  for (const part of value.split(/[,;]/)) {
    const name = part.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }

  return names;
}

export interface ParseContactCsvResult {
  rows: ParsedContactRow[];
  /**
   * True when the CSV header includes the required `phone` column.
   * `rows` is empty both when the column is missing and when the file
   * simply has no usable data rows; callers that need to tell those
   * apart (to pick the right error message) read this flag.
   */
  hasPhoneColumn: boolean;
  /** True when the CSV header includes a `tags` column. */
  hasTagsColumn: boolean;
  /** True when the CSV header includes a `company` column. */
  hasCompanyColumn: boolean;
}

export function parseContactCsv(text: string): ParseContactCsvResult {
  // Excel's "CSV UTF-8" starts with a byte-order mark, which would make the
  // first header "\ufeffphone" and hide the phone column.
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (lines.length < 2) {
    return {
      rows: [],
      hasPhoneColumn: false,
      hasTagsColumn: false,
      hasCompanyColumn: false,
    };
  }

  const delimiter = detectDelimiter(lines[0]);
  const headers = parseCsvLine(lines[0], delimiter).map((h) =>
    h.trim().toLowerCase().replace(/["']/g, '')
  );

  const phoneIdx = headers.indexOf('phone');
  if (phoneIdx === -1) {
    return {
      rows: [],
      hasPhoneColumn: false,
      hasTagsColumn: false,
      hasCompanyColumn: false,
    };
  }

  const nameIdx = headers.indexOf('name');
  const emailIdx = headers.indexOf('email');
  const companyIdx = headers.indexOf('company');
  const tagsIdx = headers.indexOf('tags');
  const consentStatusIdx = headers.indexOf('consent_status');
  const consentAtIdx = headers.indexOf('consent_at');
  const consentSourceIdx = headers.indexOf('consent_source');
  const consentEvidenceIdx = headers.indexOf('consent_evidence');

  const hasConsentColumns =
    consentStatusIdx >= 0 ||
    consentAtIdx >= 0 ||
    consentSourceIdx >= 0 ||
    consentEvidenceIdx >= 0;

  const rows: ParsedContactRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const values = parseCsvLine(line, delimiter);
    // A row with no usable phone is pushed through rather than dropped
    // here — dedupeByPhone (shared with the webhook/manual-form paths)
    // already treats an empty normalized key as invalid, and counting
    // it there means the import result can tell the user "N contacts
    // had no phone" instead of the row just vanishing with the total
    // row count silently short of what's actually in the file.
    const phone = values[phoneIdx]?.replace(/["']/g, '').trim() ?? '';

    rows.push({
      phone,
      name:
        nameIdx >= 0
          ? values[nameIdx]?.replace(/["']/g, '').trim() || undefined
          : undefined,
      email:
        emailIdx >= 0
          ? values[emailIdx]?.replace(/["']/g, '').trim() || undefined
          : undefined,
      company:
        companyIdx >= 0
          ? values[companyIdx]?.replace(/["']/g, '').trim() || undefined
          : undefined,
      tagNames:
        tagsIdx >= 0 ? parseTagCell(values[tagsIdx]?.replace(/["']/g, '')) : [],
      ...(hasConsentColumns
        ? {
            consent: parseCsvConsent({
              status:
                consentStatusIdx >= 0
                  ? values[consentStatusIdx]?.replace(/["']/g, '')
                  : undefined,
              at:
                consentAtIdx >= 0
                  ? values[consentAtIdx]?.replace(/["']/g, '')
                  : undefined,
              source:
                consentSourceIdx >= 0
                  ? values[consentSourceIdx]?.replace(/["']/g, '')
                  : undefined,
              evidence:
                consentEvidenceIdx >= 0
                  ? values[consentEvidenceIdx]?.replace(/["']/g, '')
                  : undefined,
            }),
          }
        : {}),
    });
  }

  return {
    rows,
    hasPhoneColumn: true,
    hasTagsColumn: tagsIdx >= 0,
    hasCompanyColumn: companyIdx >= 0,
  };
}

/**
 * Excel writes ";" instead of "," where the decimal separator is a comma
 * (pt-BR, es, most of Europe), and some exports use tabs. Pick the one the
 * header line uses most, outside quotes; "," when there is none.
 */
function detectDelimiter(header: string): string {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (const char of header) {
    if (char === '"') inQuotes = !inQuotes;
    else if (!inQuotes && char in counts) counts[char]++;
  }
  let best = ',';
  for (const d of [';', '\t']) if (counts[d] > counts[best]) best = d;
  return best;
}

/** Simple CSV line parse (handles quoted fields). */
function parseCsvLine(line: string, delimiter = ','): string[] {
  const values: string[] = [];
  let current = '';
  let inQuotes = false;

  for (const char of line) {
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === delimiter && !inQuotes) {
      values.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  values.push(current.trim());
  return values;
}
