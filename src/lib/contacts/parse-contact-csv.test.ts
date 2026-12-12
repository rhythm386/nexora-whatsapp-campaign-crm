import { describe, expect, it } from 'vitest';
import { parseContactCsv, parseTagCell } from './parse-contact-csv';

describe('parseTagCell', () => {
  it('splits comma-separated tags and trims whitespace', () => {
    expect(parseTagCell(' VIP , Lead ,  ')).toEqual(['VIP', 'Lead']);
  });

  it('splits semicolon-separated tags', () => {
    expect(parseTagCell('VIP; Lead; Customer')).toEqual([
      'VIP',
      'Lead',
      'Customer',
    ]);
  });

  it('de-dupes case-insensitively', () => {
    expect(parseTagCell('vip, VIP, Lead')).toEqual(['vip', 'Lead']);
  });

  it('returns empty for blank values', () => {
    expect(parseTagCell('')).toEqual([]);
    expect(parseTagCell(undefined)).toEqual([]);
  });
});

describe('parseContactCsv', () => {
  it('parses optional tags column', () => {
    const csv = `phone,name,tags
+15551234567,Alice,"VIP, Lead"
+15559876543,Bob,Customer`;

    expect(parseContactCsv(csv)).toEqual({
      hasPhoneColumn: true,
      hasTagsColumn: true,
      hasCompanyColumn: false,
      rows: [
        {
          phone: '+15551234567',
          name: 'Alice',
          email: undefined,
          company: undefined,
          tagNames: ['VIP', 'Lead'],
        },
        {
          phone: '+15559876543',
          name: 'Bob',
          email: undefined,
          company: undefined,
          tagNames: ['Customer'],
        },
      ],
    });
  });

  it('keeps a row with an empty phone cell instead of dropping it silently', () => {
    const csv = `phone,name
+15551234567,Alice
,Bob`;

    const { rows } = parseContactCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({
      phone: '',
      name: 'Bob',
      email: undefined,
      company: undefined,
      tagNames: [],
    });
  });

  it('returns empty tagNames when tags column is absent', () => {
    const csv = `phone,name
+15551234567,Alice`;

    expect(parseContactCsv(csv)).toEqual({
      hasPhoneColumn: true,
      hasTagsColumn: false,
      hasCompanyColumn: false,
      rows: [
        {
          phone: '+15551234567',
          name: 'Alice',
          email: undefined,
          company: undefined,
          tagNames: [],
        },
      ],
    });
  });

  it('reads Excel exports: byte-order mark, semicolons and tabs', () => {
    const expected = {
      hasPhoneColumn: true,
      hasTagsColumn: true,
      hasCompanyColumn: false,
      rows: [
        { phone: '+5511999990000', name: 'Ana', email: undefined, company: undefined, tagNames: ['VIP', 'Lead'] },
      ],
    };
    expect(parseContactCsv('\uFEFFphone;name;tags\r\n+5511999990000;Ana;"VIP, Lead"')).toEqual(expected);
    expect(parseContactCsv('phone\tname\ttags\n+5511999990000\tAna\tVIP; Lead')).toEqual(expected);
    expect(parseContactCsv('\uFEFFphone,name,tags\n+5511999990000,Ana,"VIP, Lead"')).toEqual(expected);
  });

  it('validates optional consent columns and rejects incomplete opt-in records', () => {
    const csv = `phone,name,consent_status,consent_at,consent_source,consent_evidence
+15550101,Valid OptIn,opted_in,2026-12-01T10:00:00Z,web_form,form-123
+15550102,Missing Source,opted_in,2026-12-01T10:00:00Z,,
+15550103,Invalid Date,opted_in,not-a-date,web_form,
+15550104,Opted Out,opted_out,2026-12-02T12:00:00Z,csv_import,stop-list
+15550105,Arbitrary Value,yes,2026-12-01T10:00:00Z,web_form,`;

    const { rows } = parseContactCsv(csv);
    expect(rows).toHaveLength(5);

    expect(rows[0].consent).toEqual({
      consent_status: 'opted_in',
      consent_at: '2026-12-01T10:00:00.000Z',
      consent_source: 'web_form',
      consent_evidence: 'form-123',
      opted_out_at: null,
    });
    expect(rows[1].consent?.consent_status).toBe('unknown');
    expect(rows[1].consent?.consent_at).toBeNull();
    expect(rows[2].consent?.consent_status).toBe('unknown');
    expect(rows[3].consent).toEqual({
      consent_status: 'opted_out',
      consent_at: null,
      consent_source: 'csv_import',
      consent_evidence: 'stop-list',
      opted_out_at: '2026-12-02T12:00:00.000Z',
    });
    expect(rows[4].consent?.consent_status).toBe('unknown');
  });
});
