import { hasReaderOf, isFreeOnSite, versionTraits } from './version-traits';

/**
 * Признаки версии (`F09-9` п.7b, решение `F09 | F09-9 п.7b` 4а, 8): читалка — только у текстовой версии
 * с главами, «бесплатно» — только при читалке или аудио.
 */
describe('versionTraits (F09-9 7b)', () => {
  const counts = { chapters: 3, audioChapters: 0, summaries: 0, analyses: 0 };

  it('a text version with chapters has a reader', () => {
    expect(versionTraits({ type: 'text', _count: counts })).toEqual({
      hasReader: true,
      hasAudio: false,
      hasSummary: false,
      hasAnalysis: false,
    });
  });

  it('hasReaderOf is the one reader rule: text type and at least one chapter', () => {
    expect(hasReaderOf('text', 1)).toBe(true);
    expect(hasReaderOf('text', 0)).toBe(false);
    expect(hasReaderOf('referral', 5)).toBe(false);
    expect(hasReaderOf('audio', 5)).toBe(false);
  });

  it('a referral or audio version with chapters has no reader', () => {
    expect(versionTraits({ type: 'referral', _count: counts }).hasReader).toBe(false);
    expect(versionTraits({ type: 'audio', _count: counts }).hasReader).toBe(false);
  });

  it('audio, summary and analysis come from their counters', () => {
    const traits = versionTraits({
      type: 'audio',
      _count: { chapters: 0, audioChapters: 2, summaries: 1, analyses: 1 },
    });
    expect(traits).toEqual({
      hasReader: false,
      hasAudio: true,
      hasSummary: true,
      hasAnalysis: true,
    });
  });

  it('free only with a reader or audio', () => {
    const none = { hasReader: false, hasAudio: false, hasSummary: true, hasAnalysis: true };
    expect(isFreeOnSite(none)).toBe(false);
    expect(isFreeOnSite({ ...none, hasReader: true })).toBe(true);
    expect(isFreeOnSite({ ...none, hasAudio: true })).toBe(true);
  });
});
