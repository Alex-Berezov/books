import { checkAnalysisRefs } from '../../book-analysis/book-analysis-refs';
import { EMPTY_BOOK_ANALYSIS } from '../../book-analysis/book-analysis-data';
import { stableJson } from '../../../shared/json/stable-json';
import {
  analysisDataJson,
  AnalysisItem,
  AnalysisTarget,
  AnalysisWriteData,
  blockPrint,
  emptyAnalysisData,
  errorPath,
  pathInTarget,
  readAnalysisData,
  regenBase,
  RegenResult,
  targetValue,
  withoutRegen,
  withRegenerated,
  withRegenTaken,
  sourceKey,
  withSources,
  withRegenDropped,
  speakerPath,
  withStepFixes,
} from './analysis-write.data';

/**
 * Данные хода анализа (`tech.md` §5): отпечаток блока не зависит от порядка ключей jsonb (Л2),
 * чтение проверяет форму, элемент не той формы пишется назад как был.
 */
describe('analysis run data', () => {
  it('the print of a block does not depend on the key order (jsonb reorders keys, Л2)', () => {
    const a = [{ key: 'anna', name: 'Anna', arc: { from: 'x', to: 'y' } }];
    const b = [{ arc: { to: 'y', from: 'x' }, name: 'Anna', key: 'anna' }];
    expect(stableJson(a)).toBe(stableJson(b));
    expect(blockPrint(a)).toBe(blockPrint(b));
    expect(blockPrint(a)).not.toBe(blockPrint([{ ...a[0], name: 'Anne' }]));
    expect(blockPrint(null)).toBe(blockPrint(undefined));
  });

  it('a facts subfield is its own unit: the value of the subfield, not of the block', () => {
    const stored = { ...EMPTY_BOOK_ANALYSIS, facts: { settingPlace: 'Town', genre: 'novel' } };
    expect(targetValue(stored, 'facts.settingPlace')).toBe('Town');
    expect(targetValue(stored, 'facts.narrator')).toBeNull();
    expect(targetValue(stored, 'characters')).toBeNull();
  });

  it('reads its own form back; a broken item stays in place and goes back as it was', () => {
    const data = emptyAnalysisData({ characters: true }, { characters: blockPrint(null) });
    const json = analysisDataJson({
      ...data,
      steps: [
        {
          step: 1,
          verdict: 'ok',
          remarks: [{ code: 'NOT_IN_TEXT', where: 'characters.anna', note: 'n', by: 'model' }],
          attempt: 1,
          outcome: 'done',
          failedReason: null,
          authorModel: 'z-ai/glm-5.3',
          review: { kind: 'answered', model: 'openai/gpt-6-luna' },
          source: 'text',
          dropped: [{ code: 'LIMIT_OUT', path: 'characters', note: 'cut' }],
        },
      ],
      items: [
        {
          target: 'characters',
          step: 1,
          verdict: 'ok',
          remarks: [],
          review: null,
          outcome: 'written',
          hash: null,
          value: [{ key: 'anna' }],
          failedReason: null,
          links: false,
          regen: null,
          regenFailedReason: null,
        },
      ],
      themeLinks: { characters: { anna: ['loss'] }, keyQuotes: {} },
      droppedQuotes: [{ step: 2, path: 'keyQuotes.0', text: 't', chapter: 1, reason: 'NOT_FOUND' }],
    });
    const raw = JSON.parse(JSON.stringify(json)) as { items: unknown[] };
    raw.items.push({ target: 'nope' });
    const read = readAnalysisData(raw);
    expect(read.steps[0]).toMatchObject({
      step: 1,
      source: 'text',
      dropped: [{ code: 'LIMIT_OUT' }],
    });
    expect(read.items[0]).toMatchObject({ target: 'characters', outcome: 'written' });
    expect(read.items[1]).toMatchObject({ outcome: 'none', failedReason: 'DRAFT_DATA_INVALID' });
    expect(read.owns).toEqual({ characters: true });
    expect(read.themeLinks).toEqual({ characters: { anna: ['loss'] }, keyQuotes: {} });
    expect(read.droppedQuotes).toHaveLength(1);
    expect((analysisDataJson(read) as { items: unknown[] }).items[1]).toEqual({ target: 'nope' });
  });

  it('a broken step record is not dropped silently: stepsBroken, the next step number is not guessed', () => {
    const good = {
      step: 1,
      verdict: 'ok',
      remarks: [],
      attempt: 1,
      outcome: 'done',
      dropped: [],
    };
    expect(readAnalysisData({ steps: [good] }).stepsBroken).toBe(false);
    expect(readAnalysisData({ steps: [good, { step: 2 }] }).stepsBroken).toBe(true);
    expect(readAnalysisData({ steps: [{ ...good, step: 2 }] }).stepsBroken).toBe(true);
    expect(readAnalysisData({ steps: 'x' }).stepsBroken).toBe(true);
    expect('stepsBroken' in (analysisDataJson(readAnalysisData({})) as object)).toBe(false);
  });

  it('not its form at all - an empty run without rights on blocks', () => {
    // Нет поля `stepsTotal` - ход `F07-1`, три шага (`F07-2a`).
    expect(readAnalysisData('x')).toEqual({ ...emptyAnalysisData({}, {}), stepsTotal: 3 });
  });
});

describe('pathInTarget (F07-1b, blocker 4)', () => {
  it('a path belongs to its unit of write on a segment border only', () => {
    expect(pathInTarget('facts.settingTime', 'facts.settingTime')).toBe(true);
    expect(pathInTarget('keyQuotes.2', 'keyQuotes')).toBe(true);
    expect(pathInTarget('characters[key=anna].name', 'characters')).toBe(true);
    expect(pathInTarget('characters: unknown key', 'characters')).toBe(true);
    // Префикс без границы сегмента - чужое поле.
    expect(pathInTarget('facts.settingTime', 'facts.setting' as AnalysisTarget)).toBe(false);
    expect(pathInTarget('keyQuotesExtra.0', 'keyQuotes')).toBe(false);
    expect(pathInTarget('facts.settingPlace', 'facts.settingTime')).toBe(false);
    // Путь всего `facts` - и каждого подполя: одно правило у ответа перегенерации и у выбросов хода.
    expect(pathInTarget('facts', 'facts.settingTime')).toBe(true);
    expect(pathInTarget('facts', 'characters')).toBe(false);
  });
});

describe('the result of a regeneration in the data of the run (F07-1b, /fix 1 blockers 2, 3, 5, 9; /fix 2 blocker 4)', () => {
  const item = (patch: Partial<AnalysisItem> = {}): AnalysisItem => ({
    target: 'characters',
    step: 1,
    verdict: 'ok',
    remarks: [],
    review: null,
    outcome: 'written',
    hash: null,
    value: [{ key: 'old' }],
    failedReason: null,
    links: false,
    regen: { operationId: 'op2', remark: null, pending: null, previous: null },
    regenFailedReason: null,
    ...patch,
  });
  const result = (patch: Partial<RegenResult> = {}): RegenResult => ({
    value: [{ key: 'new' }],
    verdict: 'ok',
    remarks: [],
    review: { kind: 'answered', model: 'r' },
    droppedQuotes: [],
    ...patch,
  });
  const data = (items: AnalysisItem[]): AnalysisWriteData => ({
    ...emptyAnalysisData({}, {}),
    steps: [],
    items,
    merged: { characters: [{ key: 'old' }] as never, keyQuotes: [] },
    droppedQuotes: [
      { step: 1, path: 'characters.0.quote', text: 'old drop', chapter: 1, reason: 'NOT_FOUND' },
      { step: 1, path: 'facts.settingTime', text: 'neighbour', chapter: 1, reason: 'NOT_FOUND' },
    ],
  });

  it('a block in the analysis is regenerated from the saved content (keys of the editor); a proposal - from the content of the run', () => {
    const stored = {
      ...EMPTY_BOOK_ANALYSIS,
      characters: [{ key: 'saved', name: 'S', role: 'main' as const }],
    };
    for (const outcome of ['written', 'accepted'] as const) {
      expect(regenBase(item({ outcome }), stored)).toEqual(stored.characters);
    }
    expect(regenBase(item({ outcome: 'proposed' }), stored)).toEqual([{ key: 'old' }]);
    expect(regenBase(item({ outcome: 'none', value: null }), stored)).toEqual(stored.characters);
  });

  it('the waiting result changes neither merged nor the dropped quotations nor the record of the step; the block before it is kept', () => {
    const before = data([item()]);
    const drop = {
      step: 1 as const,
      path: 'characters.1.quote',
      text: 'new drop',
      chapter: 2,
      reason: 'NOT_FOUND' as const,
    };
    const waiting = withRegenerated(before, 0, result({ droppedQuotes: [drop] }));
    expect(waiting.merged).toBe(before.merged);
    expect(waiting.droppedQuotes).toBe(before.droppedQuotes);
    expect(waiting.steps).toBe(before.steps);
    expect(waiting.items[0]).toMatchObject({
      outcome: 'waiting',
      value: [{ key: 'new' }],
      pendingDropped: [drop],
    });
    expect(waiting.items[0].regen?.previous).toMatchObject({
      outcome: 'written',
      value: [{ key: 'old' }],
      regen: null,
    });
  });

  it('a cancel or a failure before the decision rolls the block back; merged and the dropped quotations stay as before', () => {
    const before = data([item()]);
    const rolledBack = withoutRegen(withRegenerated(before, 0, result()), 0, null);
    expect(rolledBack.items[0]).toMatchObject({
      outcome: 'written',
      value: [{ key: 'old' }],
      regen: null,
    });
    expect(rolledBack.items[0].pendingDropped ?? null).toBeNull();
    expect(rolledBack.merged).toEqual(before.merged);
    expect(rolledBack.droppedQuotes).toEqual(before.droppedQuotes);
    const settled = withoutRegen(
      { ...before, items: [{ ...item(), outcome: 'proposed', value: [{ key: 'new' }] }] },
      0,
      'DRAFT_TOO_LONG',
    );
    expect(settled.items[0]).toMatchObject({
      outcome: 'proposed',
      regen: null,
      regenFailedReason: 'DRAFT_TOO_LONG',
    });
  });

  it('taken into the analysis (written or accepted): the block goes into merged, the dropped quotations of this unit are replaced, not those of a neighbour subfield', () => {
    const drop = {
      step: 1 as const,
      path: 'facts.settingPlace',
      text: 'new drop',
      chapter: 2,
      reason: 'NOT_FOUND' as const,
    };
    const facts = item({ target: 'facts.settingPlace', value: 'Town' });
    const before: AnalysisWriteData = {
      ...data([facts]),
      droppedQuotes: [
        { step: 1, path: 'facts.settingPlace', text: 'own', chapter: 1, reason: 'NOT_FOUND' },
        { step: 1, path: 'facts.settingTime', text: 'neighbour', chapter: 1, reason: 'NOT_FOUND' },
      ],
    };
    const waiting = withRegenerated(
      before,
      0,
      result({ value: 'River town', droppedQuotes: [drop] }),
    );
    const taken = withRegenTaken(
      { ...waiting, items: [{ ...waiting.items[0], outcome: 'written' }] },
      0,
      'River town, as written',
    );
    // В merged - записанное значение (/fix 3, блокер 4), а не значение итога.
    expect(taken.merged.facts).toEqual({ settingPlace: 'River town, as written' });
    expect(taken.droppedQuotes.map((d) => d.text)).toEqual(['neighbour', 'new drop']);
    expect(taken.items[0].pendingDropped).toBeNull();
    // Не из перегенерации - ничего не меняется.
    expect(withRegenTaken(before, 0, 'x')).toBe(before);
  });

  it('themes taken into the analysis drop the links to a theme the regeneration removed (T219, LEGACY-514)', () => {
    const themes = item({
      target: 'themes',
      step: 3,
      outcome: 'written',
      pendingDropped: [],
      pendingLinks: { characters: { anna: ['home'] }, keyQuotes: {} },
    });
    const before = {
      ...data([themes]),
      merged: { themes: [{ key: 'gone' }, { key: 'loss' }] as never },
      themeLinks: {
        characters: { anna: ['gone', 'loss', 'unseen'], boris: ['gone'] },
        keyQuotes: { q: ['gone'] },
      },
    };
    const taken = withRegenTaken(before, 0, [{ key: 'loss' }, { key: 'home' }]);
    expect(taken.themeLinks).toEqual({
      characters: { anna: ['loss', 'unseen', 'home'], boris: [] },
      keyQuotes: { q: [] },
    });
    // Блок не тем: связи хода как есть.
    const other = withRegenTaken(
      { ...before, items: [{ ...before.items[0], target: 'characters', pendingLinks: null }] },
      0,
      [{ key: 'x' }],
    );
    expect(other.themeLinks).toEqual(before.themeLinks);
  });

  it('the block before the regeneration and the pending dropped quotations survive the round trip through the stored data', () => {
    const drop = {
      step: 1 as const,
      path: 'characters.0',
      text: 'd',
      chapter: 1,
      reason: 'NOT_FOUND' as const,
    };
    const waiting = withRegenerated(data([item()]), 0, result({ droppedQuotes: [drop] }));
    const read = readAnalysisData(JSON.parse(JSON.stringify(analysisDataJson(waiting))));
    expect(read.items[0].regen?.previous).toMatchObject({
      outcome: 'written',
      value: [{ key: 'old' }],
    });
    expect(read.items[0].pendingDropped).toEqual([drop]);
  });
});

describe('the snapshot of the input of a regeneration (T261)', () => {
  const stored = {
    ...EMPTY_BOOK_ANALYSIS,
    characters: [{ key: 'anna', name: 'Anna', role: 'main' as const }],
    mainIdea: 'idea',
  };
  const input = {
    stored,
    base: [{ key: 'anna' }],
  };
  const item = (patch: Partial<AnalysisItem> = {}): AnalysisItem => ({
    target: 'keyQuotes',
    step: 2,
    verdict: 'ok',
    remarks: [],
    review: null,
    outcome: 'written',
    hash: null,
    value: [],
    failedReason: null,
    links: false,
    regen: { operationId: 'op2', remark: null, pending: null, input, previous: null },
    regenFailedReason: null,
    ...patch,
  });
  const withItems = (items: AnalysisItem[]): AnalysisWriteData => ({
    ...emptyAnalysisData({}, {}),
    items,
  });

  it('survives the round trip through the stored data; a record before T261 reads without it', () => {
    const read = readAnalysisData(
      JSON.parse(JSON.stringify(analysisDataJson(withItems([item()])))),
    );
    expect(read.items[0].regen?.input).toEqual(input);
    const old = item({
      regen: { operationId: 'op2', remark: null, pending: null, previous: null },
    });
    const back = readAnalysisData(JSON.parse(JSON.stringify(analysisDataJson(withItems([old])))));
    expect(back.items[0].regen).not.toHaveProperty('input');
  });

  // `F09-12`, решение арбитра `F09 | F09-12 круг 2` K1: страница ключей снимка переживает запись;
  // страница не той формы - нет страницы (живой расчёт), а снимок остаётся.
  it('the key page of the snapshot survives the round trip; a key page of the wrong shape is dropped', () => {
    const keyPage = { keyQuotes: [{ text: 'Q', chapter: 1 }], style: [] };
    const withPage = item({
      regen: {
        operationId: 'op2',
        remark: null,
        pending: null,
        input: { ...input, keyPage },
        previous: null,
      },
    });
    const read = readAnalysisData(
      JSON.parse(JSON.stringify(analysisDataJson(withItems([withPage])))),
    );
    expect(read.items[0].regen?.input?.keyPage).toEqual(keyPage);
    for (const bad of [null, 'x', { keyQuotes: [] }, { keyQuotes: 'x', style: [] }]) {
      const raw = JSON.parse(JSON.stringify(analysisDataJson(withItems([withPage]))));
      raw.items[0].regen.input.keyPage = bad;
      const back = readAnalysisData(raw).items[0].regen?.input;
      expect(back).toEqual(input);
    }
  });

  it('a snapshot of the wrong shape is no snapshot', () => {
    for (const bad of [null, 'x', { base: 1 }, { stored: 'x', base: 1 }]) {
      const raw = JSON.parse(JSON.stringify(analysisDataJson(withItems([item()]))));
      raw.items[0].regen.input = bad;
      expect(readAnalysisData(raw).items[0].regen).not.toHaveProperty('input');
    }
  });
});

describe('the address of a source (F07-2b)', () => {
  it('one address in different forms is one source: scheme, case of the host, final slash', () => {
    expect(sourceKey('http://En.Wikipedia.org/wiki/X/')).toBe(
      sourceKey('https://en.wikipedia.org/wiki/X'),
    );
    expect(sourceKey('https://a.example/x?b=1')).not.toBe(sourceKey('https://a.example/x?b=2'));
    // `www.` - тот же сайт; другой порт - другой адрес.
    expect(sourceKey('https://www.example.com/x')).toBe(sourceKey('https://example.com/x'));
    expect(sourceKey('https://host:8443/a')).not.toBe(sourceKey('http://host/a'));
    expect(sourceKey(' not an address ')).toBe('not an address');
  });

  it('withSources keeps the saved ones and adds only new addresses', () => {
    const saved = [{ title: 'A', url: 'https://a.example/x' }];
    expect(
      withSources(saved, [
        { title: 'A again', url: 'http://A.example/x/' },
        { title: 'B', url: 'https://b.example/' },
      ]),
    ).toEqual([saved[0], { title: 'B', url: 'https://b.example/' }]);
  });
});

describe('the reasons of a regeneration in the run (F07-2b, decision F07 | F07-2b, round 4)', () => {
  const step5 = {
    step: 5 as const,
    verdict: 'flags' as const,
    remarks: [],
    attempt: 1 as const,
    outcome: 'done' as const,
    failedReason: null,
    authorModel: 'm',
    review: null,
    source: 'none' as const,
    dropped: [
      { code: 'SOURCE_UNREACHABLE' as const, path: 'sources.0', note: 'a.example did not open' },
      { code: 'SOURCE_UNVERIFIED' as const, path: 'context.1', note: 'old' },
    ],
  };
  const run = () => ({ ...emptyAnalysisData({}, {}), steps: [step5] });
  const regenFixes = [
    { code: 'SOURCE_UNREACHABLE' as const, path: 'sources.0', note: 'b.example did not open' },
    { code: 'SOURCE_UNVERIFIED' as const, path: 'context.1', note: 'new' },
  ];
  const dropped = [{ title: 'B', host: 'b.example', reason: 'SOURCE_UNREACHABLE' as const }];

  it('a source reason of the regeneration is added next to the one of the run, not over it; other reasons are replaced by code and path', () => {
    const next = withRegenDropped(run(), 5, regenFixes, dropped);
    expect(next.steps[0].dropped).toEqual([
      { code: 'SOURCE_UNREACHABLE', path: 'sources.0', note: 'a.example did not open' },
      { code: 'SOURCE_UNVERIFIED', path: 'context.1', note: 'new' },
      { code: 'SOURCE_UNREACHABLE', path: 'sources.0', note: 'b.example did not open' },
    ]);
    expect(next.droppedSources).toEqual(dropped);
  });

  it('the same regeneration again adds no duplicate reason and no duplicate dropped source', () => {
    const once = withRegenDropped(run(), 5, regenFixes, dropped);
    const twice = withRegenDropped(once, 5, regenFixes, dropped);
    // Порядок не важен (заменённая причина встаёт в конец, как у `withStepFixes`), повторов нет.
    expect(twice.steps[0].dropped).toHaveLength(once.steps[0].dropped.length);
    expect(twice.steps[0].dropped).toEqual(expect.arrayContaining(once.steps[0].dropped));
    expect(twice.droppedSources).toEqual(dropped);
  });
});

// `T256` (ж): путь говорящего - номер в том блоке цитат, с которым сверялись; вторая замена героев
// говорит о другой цитате под тем же номером и не затирает причину первой.
describe('withStepFixes: the reasons about a speaker are added, not replaced (T256)', () => {
  const step1 = {
    step: 1 as const,
    verdict: 'ok' as const,
    remarks: [],
    attempt: 1 as const,
    outcome: 'done' as const,
    failedReason: null,
    authorModel: 'm',
    review: null,
    source: 'text' as const,
    dropped: [
      { code: 'IMPORT_INVALID' as const, path: 'keyQuotes.2.speakerKey', note: '"boris" is gone' },
      { code: 'LIMIT_OUT' as const, path: 'characters', note: 'old' },
    ],
  };
  const steps = [step1];

  it('a reason about another quotation under the same number stays; other reasons are replaced by code and path', () => {
    const next = withStepFixes(steps, 1, [
      { code: 'IMPORT_INVALID', path: 'keyQuotes.2.speakerKey', note: '"anna" is gone' },
      { code: 'LIMIT_OUT', path: 'characters', note: 'new' },
    ]);
    expect(next[0].dropped).toEqual([
      { code: 'IMPORT_INVALID', path: 'keyQuotes.2.speakerKey', note: '"boris" is gone' },
      { code: 'IMPORT_INVALID', path: 'keyQuotes.2.speakerKey', note: '"anna" is gone' },
      { code: 'LIMIT_OUT', path: 'characters', note: 'new' },
    ]);
  });

  it('the speaker path is the one the refs check writes', () => {
    const errors = checkAnalysisRefs({
      ...EMPTY_BOOK_ANALYSIS,
      keyQuotes: [
        { text: 'a', chapter: 1 },
        { text: 'b', chapter: 1, speakerKey: 'ghost' },
      ],
    });
    expect(errors.map((e) => e.path)).toEqual([speakerPath(1)]);
    const next = withStepFixes(steps, 1, [
      { ...step1.dropped[0], path: speakerPath(2), note: 'x' },
    ]);
    expect(next[0].dropped).toHaveLength(3);
  });

  it('the same reason again is not repeated', () => {
    const next = withStepFixes(steps, 1, [step1.dropped[0]]);
    expect(next[0].dropped).toEqual([step1.dropped[1], step1.dropped[0]]);
  });
});

describe('the SEO coverage in the run data (F09-5, /fix 1 p.5)', () => {
  const coverage = {
    primaryUsed: 1,
    primaryTotal: 1,
    keywords: [{ id: 'k1', phrase: 'bells', primary: true, found: true, exact: 1 }],
    warnings: [],
  };

  it('a coverage of the right form is read as written and goes back into the json', () => {
    const data = readAnalysisData({ ...emptyAnalysisData({}, {}), seoCoverage: coverage });
    expect(data.seoCoverage).toEqual(coverage);
    expect(analysisDataJson(data)).toMatchObject({ seoCoverage: coverage });
  });

  it('a record of another form is no coverage: the field is dropped', () => {
    const data = readAnalysisData({ ...emptyAnalysisData({}, {}), seoCoverage: { keywords: 'x' } });
    expect(data).not.toHaveProperty('seoCoverage');
    expect(analysisDataJson(data)).not.toHaveProperty('seoCoverage');
  });
});

describe('the cast snapshot and the reasons of a regenerated quotation block (T258)', () => {
  const base: AnalysisItem = {
    target: 'keyQuotes',
    step: 2,
    verdict: 'ok',
    remarks: [],
    review: null,
    outcome: 'written',
    hash: null,
    value: [],
    failedReason: null,
    links: false,
    regen: null,
    regenFailedReason: null,
  };
  const step2 = (dropped: AnalysisWriteData['steps'][number]['dropped']) => ({
    step: 2 as const,
    verdict: 'ok' as const,
    remarks: [],
    attempt: 1 as const,
    outcome: 'done' as const,
    failedReason: null,
    authorModel: 'm',
    review: null,
    source: 'text' as const,
    dropped,
  });
  const speaker = (n: number, note: string) => ({
    code: 'IMPORT_INVALID' as const,
    path: speakerPath(n),
    note,
  });
  const other = { code: 'LIMIT_OUT' as const, path: 'keyQuotes', note: 'limit' };

  it('a taken regenerated quotation block keeps only its own speaker reasons; other reasons and other blocks stay', () => {
    const own = speaker(0, 'own');
    const before: AnalysisWriteData = {
      ...emptyAnalysisData({}, {}),
      steps: [step2([speaker(0, 'stale'), speaker(3, 'stale'), other, own])],
      items: [{ ...base, pendingDropped: [], pendingSpeakers: [own] }],
    };
    const taken = withRegenTaken(before, 0, []);
    expect(taken.steps[0].dropped).toEqual([other, own]);
    expect(taken.items[0].pendingSpeakers).toBeNull();
    // Итог не цитат - причины говорящих как были.
    const themes = {
      ...before,
      items: [{ ...before.items[0], target: 'characters' as const, step: 2 as const }],
    };
    expect(withRegenTaken(themes, 0, []).steps[0].dropped).toEqual(before.steps[0].dropped);
    // Итог цитат без своих причин (записан до `T258`) - причины шага как были.
    const old = { ...before, items: [{ ...before.items[0], pendingSpeakers: null }] };
    expect(withRegenTaken(old, 0, []).steps[0].dropped).toEqual(before.steps[0].dropped);
  });

  it('the speaker reasons of a result go with it into the item and through the stored data', () => {
    const own = speaker(1, 'own');
    const data = withRegenerated(
      {
        ...emptyAnalysisData({}, {}),
        items: [
          { ...base, regen: { operationId: 'op', remark: null, pending: null, previous: null } },
        ],
      },
      0,
      { value: [], verdict: 'ok', remarks: [], review: null, droppedQuotes: [], speakers: [own] },
    );
    expect(data.items[0].pendingSpeakers).toEqual([own]);
    const read = readAnalysisData(JSON.parse(JSON.stringify(analysisDataJson(data))));
    expect(read.items[0].pendingSpeakers).toEqual([own]);
    // Отмена до решения возвращает блок без причин итога.
    expect(withoutRegen(data, 0, null).items[0].pendingSpeakers).toBeNull();
  });

  it('the snapshot of the cast survives the round trip of the pending text', () => {
    const cast = { stored: [{ key: 'sibyl', name: 'Sibyl', role: 'secondary' }] };
    const pending = {
      key: 'step:2',
      operationId: 'op',
      resume: { draft: { blocks: {}, droppedQuotes: [], fixes: [] }, attempt: 1, authorModel: 'm' },
      cast,
    };
    const read = readAnalysisData({ ...emptyAnalysisData({}, {}), pending });
    expect(read.pending?.cast).toEqual(cast);
    const old = readAnalysisData({
      ...emptyAnalysisData({}, {}),
      pending: { ...pending, cast: undefined },
    });
    expect(old.pending).not.toHaveProperty('cast');
  });

  it('errorPath cuts at the first colon and keeps a text without one whole (T260)', () => {
    expect(errorPath('keyQuotes.2.speakerKey: unknown')).toBe('keyQuotes.2.speakerKey');
    expect(errorPath('a: b: c')).toBe('a');
    expect(errorPath('no colon here')).toBe('no colon here');
  });
});
