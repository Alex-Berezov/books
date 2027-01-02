import {
  changedSentences,
  nameCount,
  readRevised,
  ReviseCheckInput,
  reviseCodeCheck,
  reviseLongText,
  reviseSentences,
  visibleText,
} from './text-revise.checks';
import { ReviseTarget } from './text-revise.data';

/**
 * Проверки правки кодом (`F10-1`, задание п.7; решения арбитра `F10 | F10-1` В7-В9): каждая - по
 * тексту было/стало, без модели. Каждая посадка краснеет, если убрать свою проверку.
 */

const FULL: ReviseTarget = { kind: 'summary', part: 'full' };
const BRIEF: ReviseTarget = { kind: 'summary', part: 'brief' };

const input = (patch: Partial<ReviseCheckInput> = {}): ReviseCheckInput => ({
  target: FULL,
  language: 'en',
  before: '',
  remark: null,
  names: [],
  briefSource: null,
  overspam: () => [],
  ...patch,
});

const codes = (i: ReviseCheckInput, raw: string) => reviseCodeCheck(i, raw).map((r) => r.code);

/** Десять предложений по пять слов: доля правок видна на каждом. */
const TEN = Array.from({ length: 10 }, (_, i) => `Sentence number ${i + 1} stays here.`);
const html = (sentences: readonly string[]) => `<p>${sentences.join(' ')}</p>`;

describe('text-revise checks (F10-1)', () => {
  it('a text from three sentences is long: the ±15 % share applies only to it (U5)', () => {
    expect(reviseLongText(FULL, html(TEN.slice(0, 2)))).toBe(false);
    expect(reviseLongText(FULL, html(TEN.slice(0, 3)))).toBe(true);
  });

  it('one split into sentences counts N for the share and the length', () => {
    expect(reviseSentences(visibleText(FULL, html(TEN)))).toHaveLength(10);
    expect(changedSentences(TEN, [...TEN.slice(0, 9), 'Another sentence here now.'])).toBe(1);
    // Добавленное предложение - тоже правка.
    expect(changedSentences(TEN, [...TEN, 'One more sentence added here.'])).toBe(1);
    // Одна правка (пара удалённое+добавленное) и одно удаление - два изменения (Q7).
    expect(
      changedSentences(TEN, [...TEN.slice(0, 8), 'Sentence number 9 stays here, edited now.']),
    ).toBe(2);
  });

  it('the HTML of the author is cleaned like the summary run: no event handlers, no scripts', () => {
    const raw = '<p onmouseover="alert(1)">Anna lives here.</p><script>alert(2)</script>';
    const clean = readRevised(FULL, raw) as string;
    expect(clean).not.toMatch(/onmouseover|script|alert/u);
    expect(clean).toContain('Anna lives here.');
  });

  it('a revision that keeps the text and adds one keyword sentence is clean', () => {
    const after = html([...TEN.slice(0, 9), 'Sentence number 10 stays here with the keyword.']);
    expect(codes(input({ before: html(TEN) }), after)).toEqual([]);
  });

  describe('REVISE_TOO_WIDE (В7)', () => {
    const rewritten = (n: number) =>
      html(TEN.map((s, i) => (i < n ? `Rewritten sentence ${i + 1} stays here.` : s)));

    it('more than max(2, ceil(0.3·N)) changed sentences without a remark', () => {
      expect(codes(input({ before: html(TEN) }), rewritten(3))).toEqual([]);
      expect(codes(input({ before: html(TEN) }), rewritten(4))).toEqual(['REVISE_TOO_WIDE']);
    });

    it('is not checked with a remark and on texts of fewer than 3 sentences', () => {
      expect(codes(input({ before: html(TEN), remark: 'Rewrite it' }), rewritten(10))).toEqual([]);
      const two = html(TEN.slice(0, 2));
      expect(
        codes(input({ before: two }), html(['All new one here.', 'All new two here.'])),
      ).toEqual([]);
    });
  });

  describe('REVISE_LENGTH (В8)', () => {
    it('the length moved by more than 15% without a remark', () => {
      const longer = html([...TEN.slice(0, 8), `${TEN[8]} ${'word '.repeat(10)}`, TEN[9]]);
      expect(codes(input({ before: html(TEN) }), longer)).toContain('REVISE_LENGTH');
    });

    it('with a remark the length is left to the reviewer', () => {
      const longer = html([...TEN.slice(0, 9), `${TEN[9]} ${'word '.repeat(20)}`]);
      expect(codes(input({ before: html(TEN), remark: 'Make it longer' }), longer)).toEqual([]);
    });

    it('the very short summary keeps the limits of its run always (LENGTH_OUT)', () => {
      const brief = input({ target: BRIEF, before: '<p>Short.</p>', briefSource: 1000 });
      expect(codes(brief, '<p>Still short.</p>')).toContain('LENGTH_OUT');
    });
  });

  describe('REVISE_LOST_ELEMENT', () => {
    const quote = '«Every word of this quotation stays»';
    const before = `<p>Anna says ${quote}.</p><p><img src="/a.png"><a href="/x">link</a></p>`;

    it('a quotation lost or changed', () => {
      expect(codes(input({ before }), before.replace('stays', 'goes'))).toContain(
        'REVISE_LOST_ELEMENT',
      );
    });

    it('a quotation dropped with nothing in its place', () => {
      expect(codes(input({ before }), before.replace(` ${quote}`, ''))).toEqual([
        'REVISE_LOST_ELEMENT',
      ]);
    });

    it('a new quotation added', () => {
      const after = before.replace('</p><p>', ' «A brand new quote of five words».</p><p>');
      expect(codes(input({ before }), after)).toContain('REVISE_LOST_ELEMENT');
    });

    it('a media src, a link href, a tag other than p/br, a hero name', () => {
      expect(codes(input({ before }), before.replace('/a.png', '/b.png'))).toContain(
        'REVISE_LOST_ELEMENT',
      );
      expect(codes(input({ before }), before.replace('/x', '/y'))).toContain('REVISE_LOST_ELEMENT');
      expect(codes(input({ before }), before.replace('<a href="/x">link</a>', 'link'))).toContain(
        'REVISE_LOST_ELEMENT',
      );
      expect(codes(input({ before, names: ['Anna'] }), before.replace('Anna', 'She'))).toContain(
        'REVISE_LOST_ELEMENT',
      );
      // Абзацы и переносы правка может менять.
      expect(codes(input({ before }), before.replace('</p><p>', '<br>'))).toEqual([]);
    });

    const QUOTES: ReviseTarget = { kind: 'analysis', block: 'keyQuotes' };
    const block = [
      { text: 'The quote itself', chapter: 3, comment: 'Old comment.', themeKeys: ['love'] },
    ];

    it('analysis: the skeleton of the block stays, only texts change (В9)', () => {
      const ok = [{ ...block[0], comment: 'New comment with a keyword.' }];
      expect(codes(input({ target: QUOTES, before: block }), JSON.stringify(ok))).toEqual([]);
      const moved = [{ ...block[0], chapter: 4 }];
      expect(codes(input({ target: QUOTES, before: block }), JSON.stringify(moved))).toEqual([
        'REVISE_LOST_ELEMENT',
      ]);
      const more = [...block, { ...block[0] }];
      expect(codes(input({ target: QUOTES, before: block }), JSON.stringify(more))).toContain(
        'REVISE_LOST_ELEMENT',
      );
    });

    it('analysis: the text of a key quotation is verbatim; an answer not JSON is lost', () => {
      const changed = [{ ...block[0], text: 'The quote changed' }];
      expect(codes(input({ target: QUOTES, before: block }), JSON.stringify(changed))).toEqual([
        'REVISE_LOST_ELEMENT',
      ]);
      expect(readRevised(QUOTES, 'not json')).toBeUndefined();
      expect(codes(input({ target: QUOTES, before: block }), 'not json')).toEqual([
        'REVISE_LOST_ELEMENT',
      ]);
    });
  });

  describe('F10-1a', () => {
    it('reviseLongText на блоке анализа: три предложения в текстах блока - длинный', () => {
      const idea: ReviseTarget = { kind: 'analysis', block: 'mainIdea' };
      expect(reviseLongText(idea, { text: 'One here. Two here.' })).toBe(false);
      expect(reviseLongText(idea, { text: 'One here. Two here. Three here.' })).toBe(true);
    });

    describe('п.1: «Очень кратко» без сохранённого полного - абсолютные пределы хода (арбитр F10-1a п.1)', () => {
      /** Абзацы по `words` слов: пределы хода без полного - 600..1200 слов, 5..10 абзацев. */
      const paragraphs = (count: number, words: number) =>
        Array.from(
          { length: count },
          (_, i) => `<p>${`Word${i} is here. `.repeat(Math.round(words / 3)).trim()}</p>`,
        ).join('');
      const saved = paragraphs(6, 140);
      const brief = (remark: string | null) =>
        input({ target: BRIEF, before: saved, briefSource: null, remark });

      it('в пределах без замечания и с ним - чисто, доли предложений нет', () => {
        expect(codes(brief(null), paragraphs(6, 120))).toEqual([]);
        expect(codes(brief('Livelier'), paragraphs(6, 120))).toEqual([]);
      });

      it('слов вне 600..1200 - LENGTH_OUT и без замечания, и с ним', () => {
        expect(codes(brief(null), paragraphs(6, 50))).toContain('LENGTH_OUT');
        expect(codes(brief('Longer please'), paragraphs(6, 250))).toContain('LENGTH_OUT');
      });

      it('абзацев вне 5..10 - LENGTH_OUT', () => {
        expect(codes(brief('Livelier'), paragraphs(2, 400))).toContain('LENGTH_OUT');
      });
    });

    it('п.2: имя по словам общим правилом wordForm: падеж ru не потеря, Ann не внутри Annabel, счёт вхождений', () => {
      const ru = (patch: Partial<ReviseCheckInput>) => input({ language: 'ru', ...patch });
      expect(
        codes(
          ru({ before: '<p>Анна пришла домой.</p>', names: ['Анна'] }),
          '<p>Анну увидели дома.</p>',
        ),
      ).toEqual([]);
      expect(nameCount('Аннушка пришла', 'Анна', 'ru')).toBe(0);
      // Падежи фамилий и многословное имя (круг 2).
      expect(nameCount('Соня говорит с Раскольниковым', 'Раскольников', 'ru')).toBe(1);
      expect(nameCount('рядом с Онегиным', 'Онегин', 'ru')).toBe(1);
      expect(nameCount('Анны Карениной нет', 'Анна Каренина', 'ru')).toBe(1);
      // Латиница не склоняется: целым словом.
      expect(nameCount('Annabel came and Ann left', 'Ann', 'en')).toBe(1);
      expect(nameCount('Annabel came', 'Ann', 'en')).toBe(0);
      // Апостроф режет слово: притяжательная форма и элизия - то же имя.
      expect(nameCount("Ann's house", 'Ann', 'en')).toBe(1);
      expect(nameCount("la lettre d'Artagnan", 'Artagnan', 'fr')).toBe(1);
      expect(
        codes(
          input({ before: '<p>Ann smiled.</p>', names: ['Ann'] }),
          "<p>Ann's smile was warm.</p>",
        ),
      ).toEqual([]);
      expect(
        codes(
          input({ before: "<p>Ann's dog barked.</p>", names: ['Ann'] }),
          '<p>The dog barked.</p>',
        ),
      ).toEqual(['REVISE_LOST_ELEMENT']);
      const two = '<p>Ann came. Later Ann left.</p>';
      expect(
        codes(input({ before: two, names: ['Ann'] }), '<p>Ann came. Later she left.</p>'),
      ).toEqual(['REVISE_LOST_ELEMENT']);
      expect(
        codes(input({ before: two, names: ['Ann'] }), '<p>Annabel came. Later Annabel left.</p>'),
      ).toEqual(['REVISE_LOST_ELEMENT']);
    });

    it('п.3: подполе facts.* - простой текст: ответ без JSON-кавычек принимается, JSON-строка тоже', () => {
      const fact: ReviseTarget = { kind: 'analysis', block: 'facts.settingPlace' };
      expect(readRevised(fact, ' Paris ')).toBe('Paris');
      expect(readRevised(fact, '"Paris, France"')).toBe('Paris, France');
      expect(codes(input({ target: fact, before: 'Paris' }), 'Paris, France')).toEqual([]);
      // Пустой ответ по факту - не правка: «Accept» записал бы пустую строку.
      expect(codes(input({ target: fact, before: 'Paris' }), '  ')).toEqual([
        'REVISE_LOST_ELEMENT',
      ]);
      expect(codes(input({ target: fact, before: 'Paris' }), '""')).toEqual([
        'REVISE_LOST_ELEMENT',
      ]);
      // Ответ факта - одна строка простого текста не длиннее поля: JSON, разметка, перенос - отказ.
      for (const bad of [
        '{"settingPlace":"Paris"}',
        '["Paris"]',
        'Paris\nFrance',
        '<p>Paris</p>',
        'P'.repeat(301),
      ]) {
        expect(codes(input({ target: fact, before: 'Paris' }), bad)).toEqual([
          'REVISE_LOST_ELEMENT',
        ]);
      }
      expect(codes(input({ target: fact, before: 'Paris' }), 'P'.repeat(300))).toEqual([]);
    });

    it('п.4: первое предложение правки длиннее 160 знаков у full и brief - STRUCTURE_BROKEN', () => {
      /** Первое предложение ровно в `chars` знаков (с точкой). */
      const first = (chars: number) => `${'a'.repeat(chars - 1)}.`;
      const full = input({ before: '<p>Short one.</p>' });
      expect(codes(full, `<p>${first(160)} Second one.</p>`)).toEqual([]);
      expect(codes(full, `<p>${first(161)} Second one.</p>`)).toEqual(['STRUCTURE_BROKEN']);
      const brief = input({ target: BRIEF, before: '<p>Short one.</p>', briefSource: 5 });
      expect(codes(brief, `<p>${first(161)}</p>`)).toContain('STRUCTURE_BROKEN');
      // Подзаголовок - не первое предложение.
      expect(codes(full, `<h2>${first(170)}</h2><p>Short one.</p>`)).not.toContain(
        'STRUCTURE_BROKEN',
      );
      // Правка не трогала длинное первое предложение сохранённого текста - не её вина.
      const longSaved = `<p>${first(200)} Second one.</p>`;
      expect(
        codes(input({ before: longSaved }), `<p>${first(200)} Second one, keyword.</p>`),
      ).toEqual([]);
      // Раздел пересказа этой проверки не знает.
      const section: ReviseTarget = { kind: 'summary', part: 'section', number: 1 };
      expect(
        codes(
          input({ target: section, before: '<p>Short one.</p>', remark: 'x' }),
          `<p>${first(161)}</p>`,
        ),
      ).not.toContain('STRUCTURE_BROKEN');
    });

    it('п.5: правка не снимает все абзацы текста', () => {
      const before = '<p>One sentence here.</p><p>Another one here.</p>';
      expect(codes(input({ before }), 'One sentence here. Another one here.')).toEqual([
        'REVISE_LOST_ELEMENT',
      ]);
      expect(codes(input({ before }), '<p>One sentence here. Another one here.</p>')).toEqual([]);
    });
  });

  it('REVISE_OVERSPAM: a new overuse warning on the page with the revision', () => {
    const after = html([...TEN.slice(0, 9), 'Sentence number 10 stays here, keyword.']);
    const spam = input({ before: html(TEN), overspam: (a) => (a === after ? ['overuse: k'] : []) });
    expect(codes(spam, after)).toEqual(['REVISE_OVERSPAM']);
  });
});
