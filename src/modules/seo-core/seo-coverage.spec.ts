import type { Language } from '@prisma/client';
import {
  SEO_STEM_PREFIX_MIN,
  seoCoverage,
  seoCoverageField,
  seoCoverageOf,
  withEntityCoverage,
  withSeoCoverage,
  type SeoCoverage,
} from './seo-coverage';
import { normalizeSeoPhrase } from './seo-normalize';

const one = (phrase: string, primary = true) => [{ id: 'k1', phrase, primary }];

describe('seoCoverage', () => {
  // Словоформа ключа в тексте — найден; два значимых слова в разных предложениях — не найден.
  // Значимые слова здесь - не слова маркеров словаря (их «найден» не требует, живая проверка F09-5).
  const cases: Array<[Language, string, string, string]> = [
    [
      'en',
      'heart of darkness summary',
      'Heart of Darkness: a short summary of the novella follows.',
      'This is the heart of the story. Darkness falls on the river and a summary is impossible.',
    ],
    [
      'ru',
      'обломов и штольц',
      'Краткое содержание романа: Обломова навещает Штольц.',
      'Обломов лежит на диване. Штольц здесь не поможет.',
    ],
    [
      'es',
      'resumen cien años de soledad',
      'Este resumen recorre los cien años de la soledad de los Buendía.',
      'Los cien años pasan. La soledad pesa. Un resumen breve.',
    ],
    [
      'fr',
      'madame bovary et charles',
      'Les résumés de Madame Bovary oublient souvent Charles.',
      'Madame Bovary rêve. Charles dort.',
    ],
    [
      'pt',
      'dom casmurro bentinho',
      'Nos resumos de Dom Casmurro, Bentinho narra a própria vida.',
      'Dom Casmurro desconfia. Bentinho acaba aqui.',
    ],
  ];

  it.each(cases)(
    '%s: word form found, words split across sentences not found',
    (lang, phrase, hit, miss) => {
      expect(seoCoverage([hit], lang, one(phrase)).keywords[0].found).toBe(true);
      expect(seoCoverage([miss], lang, one(phrase)).keywords[0].found).toBe(false);
    },
  );

  it('ru: inflected form of the verb is the same stem', () => {
    const c = seoCoverage(['Чем всё кончилось у Марлоу?'], 'ru', one('чем все кончится'));
    expect(c.keywords[0].found).toBe(true);
  });

  it('ru: inflected proper name matches by stem prefix', () => {
    expect(seoCoverage(['Штольц навещает Обломова.'], 'ru', one('обломов')).keywords[0].found).toBe(
      true,
    );
  });

  it('function words are not required', () => {
    // «the» и «of» служебные: ключ найден по значимым словам.
    const c = seoCoverage(['Darkness lies at the heart.'], 'en', one('the heart of darkness'));
    expect(c.keywords[0].found).toBe(true);
  });

  it('three verbatim repeats on a page warn about overuse, two do not', () => {
    const phrase = 'oblomov summary';
    const two = 'Oblomov summary one. Oblomov summary two. ' + 'Filler words here. '.repeat(80);
    const three = two + 'Oblomov summary three.';
    expect(seoCoverage([two], 'en', one(phrase)).warnings).toEqual([]);
    const c = seoCoverage([three], 'en', one(phrase));
    expect(c.keywords[0].exact).toBe(3);
    expect(c.warnings).toEqual([{ kind: 'overuse', phrase, exact: 3 }]);
  });

  it('verbatim repeats are counted per page, not across pages', () => {
    const filler = ' Filler words here.'.repeat(80);
    const page = 'Oblomov summary one. Oblomov summary two.' + filler;
    const c = seoCoverage([page, page], 'en', one('oblomov summary'));
    expect(c.keywords[0].exact).toBe(2);
    expect(c.warnings).toEqual([]);
  });

  it('keyword words above 3 % of the page warn about density', () => {
    // 2 повтора по 2 слова = 4 слова ключа на 100 слов — 4 %.
    const page = 'Oblomov summary. Oblomov summary. ' + 'word '.repeat(96);
    const c = seoCoverage([page], 'en', one('oblomov summary'));
    expect(c.warnings).toEqual([{ kind: 'density', page: 0, share: 0.04 }]);
    const ok = seoCoverage(
      ['Oblomov summary. ' + 'word '.repeat(98)],
      'en',
      one('oblomov summary'),
    );
    expect(ok.warnings).toEqual([]);
  });

  it('unused primary keyword warns, unused secondary does not; counts primary used', () => {
    const c = seoCoverage(['Oblomov sleeps. ' + 'word '.repeat(60)], 'en', [
      { id: 'a', phrase: 'oblomov', primary: true },
      { id: 'b', phrase: 'stolz', primary: true },
      { id: 'c', phrase: 'olga', primary: false },
    ]);
    expect(c.primaryUsed).toBe(1);
    expect(c.primaryTotal).toBe(2);
    expect(c.warnings).toEqual([{ kind: 'primary_missing', phrase: 'stolz' }]);
  });

  // Решение `F09 | F09-5 круг 1` S1б: основа короче 5 букв сравнивается только целиком.
  describe('stem prefix from 5 letters (S1)', () => {
    it('the limit is 5', () => {
      expect(SEO_STEM_PREFIX_MIN).toBe(5);
    });

    it('ru: «Обломова» matches the key «обломов» and the other way round', () => {
      expect(
        seoCoverage(['Штольц навещает Обломова.'], 'ru', one('обломов')).keywords[0].found,
      ).toBe(true);
      expect(seoCoverage(['Обломов спит.'], 'ru', one('обломова')).keywords[0].found).toBe(true);
    });

    it('en: a stem shorter than 5 letters is not a prefix - «book» does not find «bookshelf»', () => {
      // «bookshelf» — основа «bookshelf», у ключа — «book» (4 буквы): начало, но короче порога
      expect(seoCoverage(['A bookshelf in the room.'], 'en', one('book')).keywords[0].found).toBe(
        false,
      );
      expect(seoCoverage(['A book about a room.'], 'en', one('book')).keywords[0].found).toBe(true);
      // «booking» Snowball сам сводит к «book»: это словоформа, а не префикс
      expect(seoCoverage(['Booking a room.'], 'en', one('book')).keywords[0].found).toBe(true);
    });
  });

  it('foundPages: only the first pages give «found», all pages count repeats', () => {
    const pages = ['Oblomov sleeps.', 'Stolz visits. Stolz visits. Stolz visits.'];
    const c = seoCoverage(
      pages,
      'en',
      [
        { id: 'a', phrase: 'oblomov', primary: true },
        { id: 'b', phrase: 'stolz visits', primary: true },
      ],
      1,
    );
    expect(c.keywords.map((k) => [k.id, k.found, k.exact])).toEqual([
      ['a', true, 1],
      ['b', false, 3],
    ]);
    expect(c.primaryUsed).toBe(1);
    expect(c.warnings).toEqual([
      { kind: 'overuse', phrase: 'stolz visits', exact: 3 },
      { kind: 'density', page: 0, share: 0.5 },
      { kind: 'density', page: 1, share: 1 },
      { kind: 'primary_missing', phrase: 'stolz visits' },
    ]);
    // без предела — каждая страница
    expect(seoCoverage(pages, 'en', one('stolz visits')).keywords[0].found).toBe(true);
  });

  it('ru: overuse and density on a non-English page', () => {
    const phrase = 'обломов краткое содержание';
    const page =
      'Обломов краткое содержание. Обломов краткое содержание. Обломов краткое содержание. ' +
      'Слово '.repeat(100);
    const c = seoCoverage([page], 'ru', one(phrase));
    expect(c.keywords[0]).toEqual({ id: 'k1', phrase, primary: true, found: true, exact: 3 });
    // 3 повтора по 3 слова = 9 слов ключа на 109 слов страницы
    expect(c.warnings).toEqual([
      { kind: 'overuse', phrase, exact: 3 },
      { kind: 'density', page: 0, share: 0.083 },
    ]);
  });

  // Круг 2: элизия fr снимается для основы, дословный счёт её сохраняет.
  describe('fr elision', () => {
    it("«L'Étranger» finds the key «étranger», verbatim only with the article", () => {
      const page = ["L'Étranger de Camus commence par la mort de la mère."];
      expect(seoCoverage(page, 'fr', one('étranger')).keywords[0]).toMatchObject({
        found: true,
        exact: 0,
      });
      expect(seoCoverage(page, 'fr', one("l'étranger")).keywords[0]).toMatchObject({
        found: true,
        exact: 1,
      });
    });

    it('a typographic apostrophe is an elision too', () => {
      const page = ['L’Étranger de Camus commence par la mort de la mère.'];
      expect(seoCoverage(page, 'fr', one('étranger')).keywords[0].found).toBe(true);
    });

    it("d' and qu' are dropped too", () => {
      expect(
        seoCoverage(["Les mousquetaires de d'Artagnan."], 'fr', one('artagnan')).keywords[0].found,
      ).toBe(true);
      expect(seoCoverage(["Il pense qu'Emma rêve."], 'fr', one('emma')).keywords[0].found).toBe(
        true,
      );
    });
  });

  // Круг 2: дословный повтор — внутри предложения; стык абзаца, заголовка или предложения не повтор.
  it.each([
    ['paragraph break', 'oblomov\nsofa'],
    ['sentence end', 'Oblomov. Sofa'],
    ['heading and text', 'Oblomov\n\nSofa is old.'],
  ])('verbatim across a %s is no repeat and not found', (_, page) => {
    const c = seoCoverage([page], 'en', one('oblomov sofa'));
    expect(c.keywords[0]).toMatchObject({ found: false, exact: 0 });
  });

  // Круг 3 (E): точка перед закрывающей кавычкой или скобкой — тоже конец предложения.
  it.each([
    ['closing guillemet', 'Он сказал: «Всё кончено.» Обломов умер.'],
    ['closing bracket', '(Всё кончено.) Обломов умер.'],
  ])('a sentence end before a %s splits sentences', (_, text) => {
    expect(seoCoverage([text], 'ru', one('обломов кончено')).keywords[0].found).toBe(false);
  });

  // Круг 3 (E): слова маркера вопроса словаря для «найден» не нужны; без них ключ требует все слова.
  it.each([
    ['ru', 'чем все кончилось обломов', 'Обломов умирает тихо.'],
    ['en', 'how does oblomov end', 'In the end Oblomov dies.'],
  ] as Array<[Language, string, string]>)(
    '%s: words of the question marker are not required for «found»',
    (language, phrase, text) => {
      expect(seoCoverage([text], language, one(phrase)).keywords[0].found).toBe(true);
    },
  );

  it('a key of question words only still requires them all', () => {
    expect(seoCoverage(['Почему?'], 'ru', one('почему')).keywords[0].found).toBe(true);
    expect(seoCoverage(['Зачем?'], 'ru', one('почему')).keywords[0].found).toBe(false);
  });

  it('a question word outside the marker is still required', () => {
    expect(seoCoverage(['Обломов лежит.'], 'ru', one('обломов кто лежит')).keywords[0].found).toBe(
      false,
    );
  });

  // Живая проверка F09-5 и круг 6 PM (арбитр): слова маркеров пересказа, жанра разбора и цитат для
  // «найден» не нужны, слова темы («themes», «символы») и название книги - нужны.
  it.each([
    ['ru', 'сердце тьмы краткое содержание', 'Сердце тьмы начинается на Темзе.', true],
    ['ru', 'сердце тьмы краткое содержание', 'Повесть начинается на Темзе.', false],
    ['en', 'heart of darkness themes', 'Heart of Darkness is about colonial greed.', false],
    ['en', 'heart of darkness themes', 'The themes of Heart of Darkness are greed and fear.', true],
    ['en', 'heart of darkness analysis', 'Heart of Darkness is about colonial greed.', true],
    ['en', 'heart of darkness essay', 'Heart of Darkness is about colonial greed.', true],
    ['en', 'heart of darkness quotes', 'Marlow tells the story of Heart of Darkness.', true],
    ['en', 'heart of darkness analysis', 'The novella is about colonial greed.', false],
    ['ru', 'сердце тьмы символы', 'Сердце тьмы начинается на Темзе.', false],
    ['ru', 'сердце тьмы символы', 'Туман — один из символов «Сердца тьмы».', true],
    ['ru', 'сердце тьмы анализ', 'Сердце тьмы начинается на Темзе.', true],
    ['es', 'resumen cien años de soledad', 'Cien años de soledad empieza en Macondo.', true],
    ['es', 'cien años de soledad ensayo', 'Cien años de soledad empieza en Macondo.', true],
    ['es', 'cien años de soledad temas', 'Cien años de soledad empieza en Macondo.', false],
    ['fr', 'madame bovary dissertation', 'Madame Bovary rêve à Yonville.', true],
    ['fr', 'madame bovary thèmes', 'Madame Bovary rêve à Yonville.', false],
    ['pt', 'dom casmurro redação', 'Dom Casmurro desconfia de Capitu.', true],
    ['pt', 'dom casmurro temas', 'Dom Casmurro desconfia de Capitu.', false],
    ['fr', 'résumé madame bovary', 'Madame Bovary rêve à Yonville.', true],
    ['pt', 'resumo dom casmurro', 'Dom Casmurro desconfia de Capitu.', true],
  ] as Array<[Language, string, string, boolean]>)(
    '%s: «%s» in «%s» - found %s (intent words of the lexicon are not required)',
    (language, phrase, text, found) => {
      expect(seoCoverage([text], language, one(phrase)).keywords[0].found).toBe(found);
    },
  );

  // Круг 6 (арбитр): слова названия и автора нужны всегда, даже если совпали с маркером словаря.
  const book = (title: string, author = 'Jane Doe') => ({ title, altTitles: [], author });
  it.each([
    [
      'the plot against america summary',
      'The Plot Against America',
      'Against America we read.',
      false,
    ],
    [
      'the plot against america summary',
      'The Plot Against America',
      'The plot against America grows.',
      true,
    ],
    [
      "man's search for meaning summary",
      "Man's Search for Meaning",
      "Man's search for truth.",
      false,
    ],
    [
      "man's search for meaning summary",
      "Man's Search for Meaning",
      "Man's search for meaning.",
      true,
    ],
    ['when breath becomes air', 'When Breath Becomes Air', 'Breath becomes air.', false],
    [
      'when breath becomes air',
      'When Breath Becomes Air',
      'When breath becomes air, he writes.',
      true,
    ],
  ] as Array<[string, string, string, boolean]>)(
    'en: «%s» of «%s» in «%s» - found %s (title words are required even as markers)',
    (phrase, title, text, found) => {
      const c = seoCoverage(
        [text],
        'en',
        one(phrase),
        1,
        new Set(),
        book(normalizeSeoPhrase(title)),
      );
      expect(c.keywords[0].found).toBe(found);
    },
  );

  it('ru: the title protects only its own words - «краткое содержание» outside it is not required', () => {
    const names = book(normalizeSeoPhrase('Сердце тьмы'), normalizeSeoPhrase('Джозеф Конрад'));
    const c = seoCoverage(
      ['Сердце тьмы начинается на Темзе.'],
      'ru',
      one('сердце тьмы краткое содержание'),
      1,
      new Set(),
      names,
    );
    expect(c.keywords[0].found).toBe(true);
    const withAuthor = seoCoverage(
      ['Сердце тьмы начинается.'],
      'ru',
      one('сердце тьмы конрад анализ'),
      1,
      new Set(),
      names,
    );
    expect(withAuthor.keywords[0].found).toBe(false);
  });

  // Круг 2 `F09-9` п.7a (решение арбитра 26.12.2026): «overview», «book summary», «summary of the
  // book», «читательский дневник» и «в чем» - намерение поиска, текст их не обязан содержать.
  it.each<[Language, string, string, string, string]>([
    [
      'en',
      'The Great Gatsby',
      'the great gatsby overview',
      'The Great Gatsby follows Nick.',
      'Nick.',
    ],
    [
      'en',
      'The Great Gatsby',
      'the great gatsby book summary',
      'The Great Gatsby follows Nick.',
      'Nick.',
    ],
    [
      'en',
      'The Great Gatsby',
      'summary of the book the great gatsby',
      'The Great Gatsby follows Nick.',
      'Nick.',
    ],
    ['ru', 'Обломов', 'обломов читательский дневник', 'Обломов лежит на диване.', 'Диван.'],
    [
      'ru',
      'Обломов',
      'обломов в чем смысл',
      'Смысл жизни Обломова - покой.',
      'Обломов лежит. Смысл ускользает.',
    ],
  ])('%s: intent marker of «%s» key «%s» is not required', (language, title, key, hit, miss) => {
    const names = book(normalizeSeoPhrase(title));
    const at = (text: string) =>
      seoCoverage([text], language, one(key), 1, new Set(), names).keywords[0].found;
    expect(at(hit)).toBe(true);
    expect(at(miss)).toBe(false);
  });

  // Форма вопроса «в чем» (`questionIntent`) не требуется и после имени героя; прочие вопросительные
  // начала («что», «how») ключ требует (решения арбитра 26.12.2026, круг 3).
  it('the question form «в чем» is not required anywhere, other question starts are', () => {
    const names = book(normalizeSeoPhrase('Портрет Дориана Грея'));
    const at = (language: Language, key: string, text: string) =>
      seoCoverage([text], language, one(key), 1, new Set(), names).keywords[0].found;
    const text = 'Дориан Грей ищет смысл жизни в красоте.';
    expect(at('ru', 'дориан грей в чем смысл', text)).toBe(true);
    expect(at('ru', 'дориан грей в чем смысл', 'Дориан Грей ищет красоту.')).toBe(false);
    expect(at('ru', 'откуда дориан грей', text)).toBe(false);
    expect(at('en', 'how dorian gray dies', 'Dorian Gray dies.')).toBe(false);
  });

  it('a key of intent words only still requires them all', () => {
    expect(
      seoCoverage(['Краткое содержание.'], 'ru', one('краткое содержание')).keywords[0].found,
    ).toBe(true);
    expect(seoCoverage(['Повесть.'], 'ru', one('краткое содержание')).keywords[0].found).toBe(
      false,
    );
  });

  // Круг 3 (D): ключ — имя сущности страницы — вне лимита повторов и доли; «найден» как обычно.
  it('ownNames: the own name is out of overuse and density, still found and counted', () => {
    const page = [Array.from({ length: 10 }, () => 'Kurtz speaks.').join(' ')];
    const c = seoCoverage(page, 'en', one('Kurtz'), 1, new Set(['kurtz']));
    expect(c.keywords[0]).toMatchObject({ found: true, exact: 10 });
    expect(c.warnings).toEqual([]);
    const plain = seoCoverage(page, 'en', one('Kurtz'));
    expect(plain.warnings.map((w) => w.kind)).toEqual(['overuse', 'density']);
  });

  // Круг 2: доля — слова, покрытые хоть одним ключом, каждое слово один раз.
  it('density: nested keys in one occurrence count its words once', () => {
    const page = 'Илья Обломов краткое содержание. ' + 'слово '.repeat(96);
    const c = seoCoverage([page], 'ru', [
      { id: 'a', phrase: 'обломов', primary: true },
      { id: 'b', phrase: 'илья обломов', primary: true },
      { id: 'c', phrase: 'илья обломов краткое содержание', primary: true },
    ]);
    expect(c.keywords.map((k) => [k.id, k.found, k.exact])).toEqual([
      ['a', true, 1],
      ['b', true, 1],
      ['c', true, 1],
    ]);
    // 4 слова вхождения на 100 слов — 4 %, а не 1 + 2 + 4 = 7 %
    expect(c.warnings).toEqual([{ kind: 'density', page: 0, share: 0.04 }]);
  });

  describe('data of a run: seoCoverageField, withSeoCoverage, withEntityCoverage', () => {
    const cov = (n: number): SeoCoverage => ({
      primaryUsed: n,
      primaryTotal: 1,
      keywords: [{ id: `k${n}`, phrase: 'p', primary: true, found: n > 0, exact: n }],
      warnings: [],
    });
    // Данные хода без сводки: тип поля задаёт сигнатуру, лишнее поле — как у настоящих данных хода.
    const bare: { text: string; seoCoverage?: SeoCoverage } = { text: 't' };
    const world: { n: number; seoCoverage?: Record<string, SeoCoverage> } = { n: 1 };

    it('seoCoverageField: the valid shape is the field, anything else - no field', () => {
      expect(seoCoverageField(cov(1))).toEqual({ seoCoverage: cov(1) });
      expect(seoCoverageField(undefined)).toEqual({});
      expect(seoCoverageField({ primaryUsed: 'x' })).toEqual({});
      expect('seoCoverage' in seoCoverageField(null)).toBe(false);
    });

    it('withSeoCoverage: a coverage is set over the old one', () => {
      const data = { text: 't', seoCoverage: cov(0) };
      expect(withSeoCoverage(data, cov(1))).toEqual({ text: 't', seoCoverage: cov(1) });
      expect(withSeoCoverage(bare, cov(1))).toEqual({ text: 't', seoCoverage: cov(1) });
      expect(data.seoCoverage).toEqual(cov(0));
    });

    it('withSeoCoverage: null drops the old coverage; nothing to drop - null', () => {
      const data: { text: string; seoCoverage?: SeoCoverage } = { text: 't', seoCoverage: cov(1) };
      const next = withSeoCoverage(data, null);
      expect(next).toEqual({ text: 't' });
      expect(next && 'seoCoverage' in next).toBe(false);
      expect(data.seoCoverage).toEqual(cov(1));
      expect(withSeoCoverage(bare, null)).toBeNull();
    });

    it('withEntityCoverage: sets a key, drops a key with null, keeps the others', () => {
      const data = { n: 1, seoCoverage: { olga: cov(0), stolz: cov(2) } };
      expect(withEntityCoverage(data, new Map([['olga', cov(1)]]))).toEqual({
        n: 1,
        seoCoverage: { olga: cov(1), stolz: cov(2) },
      });
      expect(withEntityCoverage(data, new Map([['olga', null]]))).toEqual({
        n: 1,
        seoCoverage: { stolz: cov(2) },
      });
      expect(withEntityCoverage(world, new Map([['zakhar', cov(1)]]))).toEqual({
        n: 1,
        seoCoverage: { zakhar: cov(1) },
      });
      expect(data.seoCoverage).toEqual({ olga: cov(0), stolz: cov(2) });
    });

    it('withEntityCoverage: the last key dropped - no field at all', () => {
      const next = withEntityCoverage(
        { n: 1, seoCoverage: { olga: cov(1) } },
        new Map([['olga', null]]),
      );
      expect(next).toEqual({ n: 1 });
      expect(next && 'seoCoverage' in next).toBe(false);
    });

    it('withEntityCoverage: nothing changes - null', () => {
      const data = { n: 1, seoCoverage: { olga: cov(1) } };
      expect(withEntityCoverage(data, new Map([['zakhar', null]]))).toBeNull();
      expect(withEntityCoverage(data, new Map())).toBeNull();
      expect(withEntityCoverage(world, new Map([['olga', null]]))).toBeNull();
    });
  });

  describe('seoCoverageOf', () => {
    const valid = {
      primaryUsed: 1,
      primaryTotal: 2,
      keywords: [{ id: 'a', phrase: 'p', primary: true, found: true, exact: 1 }],
      warnings: [{ kind: 'primary_missing', phrase: 'q' }],
    };

    it('the shape written by the code passes as is', () => {
      expect(seoCoverageOf(valid)).toBe(valid);
      const everyKind = {
        ...valid,
        warnings: [
          { kind: 'overuse', phrase: 'p', exact: 3 },
          { kind: 'density', page: 1, share: 0.05 },
          { kind: 'primary_missing', phrase: 'q' },
        ],
      };
      expect(seoCoverageOf(everyKind)).toBe(everyKind);
      expect(seoCoverageOf({ ...valid, keywords: [], warnings: [] })).not.toBeNull();
    });

    it.each([
      ['null', null],
      ['array', [valid]],
      ['string', 'x'],
      ['no primaryUsed', { ...valid, primaryUsed: undefined }],
      ['primaryTotal as string', { ...valid, primaryTotal: '2' }],
      ['keywords not an array', { ...valid, keywords: {} }],
      ['keyword without id', { ...valid, keywords: [{ ...valid.keywords[0], id: 1 }] }],
      ['keyword phrase missing', { ...valid, keywords: [{ ...valid.keywords[0], phrase: null }] }],
      ['found not boolean', { ...valid, keywords: [{ ...valid.keywords[0], found: 'yes' }] }],
      ['exact not number', { ...valid, keywords: [{ ...valid.keywords[0], exact: '1' }] }],
      ['keyword null', { ...valid, keywords: [null] }],
      ['warnings missing', { ...valid, warnings: undefined }],
      ['warning without kind', { ...valid, warnings: [{ phrase: 'q' }] }],
      ['primary not boolean', { ...valid, keywords: [{ ...valid.keywords[0], primary: 1 }] }],
      ['overuse without exact', { ...valid, warnings: [{ kind: 'overuse', phrase: 'q' }] }],
      [
        'overuse exact as string',
        { ...valid, warnings: [{ kind: 'overuse', phrase: 'q', exact: '3' }] },
      ],
      ['density without share', { ...valid, warnings: [{ kind: 'density', page: 0 }] }],
      ['density without page', { ...valid, warnings: [{ kind: 'density', share: 0.1 }] }],
      ['primary_missing without phrase', { ...valid, warnings: [{ kind: 'primary_missing' }] }],
      ['unknown warning kind', { ...valid, warnings: [{ kind: 'spam', phrase: 'q', exact: 3 }] }],
      ['warning null', { ...valid, warnings: [null] }],
    ])('broken shape (%s) is null', (_, v) => {
      expect(seoCoverageOf(v)).toBeNull();
    });
  });
});
