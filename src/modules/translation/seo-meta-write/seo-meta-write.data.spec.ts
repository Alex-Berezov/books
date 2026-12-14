import {
  emptySeoMetaData,
  metaOnlySeoMetaData,
  readSeoMetaData,
  SEO_META_ONLY_NOTE,
} from './seo-meta-write.data';

// `F09-9` п.7b: сначала описание, мета — по нему; ход «только мета» начинается с меты.
describe('seo meta run order (F09-9 7b)', () => {
  it('a fresh run starts with the description step', () => {
    expect(emptySeoMetaData().steps.map((s) => s.name)).toEqual(['description', 'meta']);
    expect(emptySeoMetaData().step).toBe(1);
  });

  it('a meta-only run starts on the meta step with the description skipped as meta_only', () => {
    const data = metaOnlySeoMetaData();
    expect(data.step).toBe(2);
    expect(data.steps).toEqual([
      { name: 'description', status: 'skipped', note: SEO_META_ONLY_NOTE },
      { name: 'meta', status: 'pending', note: null },
    ]);
  });
});

// Чтение `ContentDraft.data` хода меты (`F09-6`): форма проверяется целиком, иначе ход начинается
// с пустых данных на шаге 1 (ревью круг 6).
describe('readSeoMetaData (F09-6)', () => {
  const good = {
    step: 2,
    steps: [
      { name: 'meta', status: 'done', note: null },
      { name: 'description', status: 'pending', note: null },
    ],
    proposal: { metaTitle: 'T', metaDescription: 'D', description: null },
    costUsd: '0.01',
  };

  it('reads data of the right shape as is', () => {
    expect(readSeoMetaData(good)).toEqual(good);
  });

  it('a proposal of the wrong shape reads as nulls; a note that is not a string as null', () => {
    const data = readSeoMetaData({
      ...good,
      steps: [{ name: 'meta', status: 'failed', note: 7 }, good.steps[1]],
      proposal: { metaTitle: 5 },
    });
    expect(data.steps[0].note).toBeNull();
    expect(data.proposal).toEqual({ metaTitle: null, metaDescription: null, description: null });
  });

  it.each([
    ['not an object', 'x'],
    ['an array', []],
    ['null', null],
    ['a step that is a string', { ...good, step: '2' }],
    ['a step that is not an integer', { ...good, step: 1.5 }],
    ['steps that are not an array', { ...good, steps: {} }],
    ['an unknown step name', { ...good, steps: [{ name: 'faq', status: 'done', note: null }] }],
    [
      'an unknown step status',
      { ...good, steps: [{ name: 'meta', status: 'done_ok', note: null }] },
    ],
    ['a cost that is not a string', { ...good, costUsd: 0.01 }],
  ])('%s reads as empty data on step 1', (_name, raw) => {
    expect(readSeoMetaData(raw)).toEqual(emptySeoMetaData());
  });
});
