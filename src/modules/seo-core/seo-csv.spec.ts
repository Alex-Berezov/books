import { SEO_CSV_COLUMNS, toSeoCsv, type SeoCsvRow } from './seo-csv';

const row = (over: Partial<SeoCsvRow>): SeoCsvRow => ({
  phrase: 'обломов',
  target: 'main_meta',
  entity: null,
  volume: null,
  tier: null,
  intent: 'find',
  exclude_reason: null,
  ...over,
});

describe('toSeoCsv (F09-1)', () => {
  it('starts with a BOM and the header, ends lines with CRLF', () => {
    const csv = toSeoCsv([row({})]);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv.slice(1).split('\r\n')).toEqual([
      SEO_CSV_COLUMNS.join(','),
      'обломов,main_meta,,,,find,',
      '',
    ]);
  });

  it('quotes commas, quotes and line breaks', () => {
    const csv = toSeoCsv([
      row({ phrase: 'he said "hi", then\nleft', entity: 'tom-reed', volume: 120 }),
    ]);
    expect(csv).toContain('"he said ""hi"", then\nleft",main_meta,tom-reed,120,');
  });

  it.each(['=HYPERLINK("x")', '+1', '-2', '@SUM(A1)', '\t=cmd', '\r=cmd'])(
    'neutralises a formula start: %s',
    (phrase) => {
      const line = toSeoCsv([row({ phrase })]).split('\r\n')[1];
      expect(line.replace(/^"/, '').startsWith(`'${phrase.slice(0, 1)}`)).toBe(true);
    },
  );

  it('does not touch numbers', () => {
    expect(toSeoCsv([row({ volume: -1 })]).split('\r\n')[1]).toBe('обломов,main_meta,,-1,,find,');
  });
});
