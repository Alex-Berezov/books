import { Language, Prisma, type PrismaClient } from '@prisma/client';
import {
  type EnsureRights,
  pruneAcceptanceVersions,
  seedSeoRobots,
  upsertAcceptanceBook,
  upsertAcceptanceChapters,
  upsertAcceptanceSummary,
  upsertAcceptanceVersion,
} from './seed-acceptance';

/**
 * Мир книги для приёмки публичных страниц (`F08-3`, `books-front` e2e;
 * `books-app-docs/features/F08-book-wiki/batches.md` F08-3 «Посадка»). Книги служебные, вне
 * `SEO_CATALOG_BOOKS`: точные числа каталога в `test/seed-dataset.e2e-spec.ts` от них не меняются.
 *
 * - `world-acceptance` — `en` и `ru`:
 *   - `anna-lark` — полный герой (все блоки), на обоих языках — hreflang из двух;
 *   - `tom-reed` — минимальный герой: только ядро; на обоих языках (`ru` с `F08-15`) — hreflang из двух;
 *   - `mira-vale` — страница есть, `isIndexable=false` (200 с `noindex`, вне карты и hreflang);
 *   - `ned-fox` — ядро и «прочитано», но `isVisible=false` — 404;
 *   - `sam-holt` — ядро, текст модели не прочитан — 404;
 *   - `lou-grey` — без ядра (нет цитат и сцен) — 404;
 *   - `anna-lark--tom-reed` — пара героев (`F08-8c`) с ядром, только `en`: оба героя на сайте,
 *     пара в списке (`isListed`, рубильник пар включён в `F08-8c-2`);
 *   - `salt-quay` — место (`F08-12c`, решение `F08 | F08-12c` R2) с ядром, только `en`: страница
 *     места и карточка в списке `/wiki` (рубильник мест включён в `F08-12c`); точки нет — вымышленное;
 *   - `brass-compass`, `high-water`, `night-crossing` — предмет, понятие и событие (`F08-13c`) с ядром,
 *     только `en`: их страницы, карточки предметов и событий и строка глоссария на `/wiki` (рубильник
 *     `WORLD_OBJECTS` включён в `F08-13c`); у события значение - под островом последней главы сцен;
 *   - `london` — реальное место (`F08-12d`, решение `F08 | F08-12d` Р5) с ядром и проверенной точкой
 *     Wikidata Q84, только `en`: литературная карта `/wiki` и малая карта страницы места. Колонка `geo`
 *     записана литералом (её пишет только сервер после Wikidata, а сид в сеть не ходит); тайлы сид
 *     не качает и не кладёт — их берёт страница (в CI фронта - подставной транспорт `WORLD_MAP_TILE_STUB`);
 *   - у книги принятая иллюстрация `anna-lark` (`F08-15`): строка `BookWorldImage` с `imageReadAt`
 *     и живой `MediaAsset` 600×800 - картинка видна на страницах героя обеих версий;
 *   - у `en` пересказ (`F08-15`, `WORLD_SUMMARY_EN`): полный текст и один раздел; имена героев стоят
 *     в абзацах, цитате и заголовке - по ним фронт проверяет ссылки на мир из пересказа;
 *   - у `ru` `anna-lark` тоже полный (все блоки, связь - с `ru` `tom-reed`, `F08-15`);
 * - `world-acceptance-noindex` — `en` с редакторским `noindex`: мир есть, но закрыт от индекса.
 * - `world-acceptance-hidden` — `en`, сущность мира есть, но скрыта (`isVisible=false`): `/wiki` — 404.
 * - `world-acceptance-nochapters` — `en` без глав (`F08-15`): `anna-lark` с текстом ядра, прочитана
 *   и видима, но без присутствия - ядра нет, страницы нет; все пункты с главой - в `mentions.stale`.
 * - `world-acceptance-long` — `en`, 25 глав с номерами 1-4 и 6-26 (`F08-15`): `kit-moss` во всех главах,
 *   кроме 13 (24 главы, подпись глав на фронте - «1–4, 6–12, 14–26»).
 *
 * Производные поля (`mentions`, `hasCore`, `coreMissing`, `isListed`, `mentionChapters`,
 * `mentionFirst`) записаны литералами: функции подсчёта живут в `src/`, а `src/` в образе сиду
 * недоступен. Что литералы совпадают с настоящим подсчётом (пересчёт версии ничего не пишет), держит
 * `test/seed-dataset.e2e-spec.ts`.
 */
export const WORLD_ACCEPTANCE = {
  book: 'world-acceptance',
  noindex: 'world-acceptance-noindex',
  hidden: 'world-acceptance-hidden',
  nochapters: 'world-acceptance-nochapters',
  long: 'world-acceptance-long',
} as const;

/** Служебные строки версии на её языке: на ru-странице не должно быть английских фраз (§1 п.9). */
const WORDS: Partial<Record<Language, { title: string; description: string; chapter: string }>> = {
  en: {
    title: 'World Acceptance',
    description: 'Service book for the book world acceptance.',
    chapter: 'Chapter',
  },
  ru: {
    title: 'Приёмка мира книги',
    description: 'Служебная книга приёмки мира книги.',
    chapter: 'Глава',
  },
};
const wordsOf = (language: Language) => WORDS[language] ?? WORDS.en!;

/** Абзацы глав `en`: имена героев стоят в известных абзацах — по ним литералы `mentions` ниже. */
const CHAPTERS_EN: Record<number, string[]> = {
  1: [
    'Anna Lark opened the old map at dawn.',
    'Tom Reed watched from the door.',
    'Anna Lark said the river would rise.',
    'Lou Grey sang in the yard.',
    'The boats waited at Salt Quay.',
    // Понятие `high-water` (F08-13c) - последним абзацем: индексы прежних абзацев не сдвигаются.
    'They called it High Water.',
  ],
  2: [
    'The river rose before noon.',
    'Anna Lark and Tom Reed crossed the bridge together.',
    'Mira Vale waited on the far bank.',
    'Sam Holt counted the boats.',
    // Реальное место `london` (F08-12d) - последними абзацами: индексы прежних абзацев не сдвигаются.
    'The flood reached London by night.',
    // Предмет `brass-compass` (F08-13c) - последним абзацем.
    'The Brass Compass pointed downriver.',
  ],
  3: [
    'Tom Reed lit the lamp in the tower.',
    'Anna Lark closed the map for the last time.',
    'Ned Fox kept the keys.',
    '"He never let the lamp go out," she said.',
    'Salt Quay stood empty by night.',
    'London kept its lamps lit.',
  ],
};

/**
 * Абзацы глав `ru`. Том Рид (`F08-15`) - последним абзацем каждой главы: индексы прежних абзацев
 * не сдвигаются. «Анной» без фамилии не считается: форма Анны - только имя целиком («Анна Ларк»).
 */
const CHAPTERS_RU: Record<number, string[]> = {
  1: [
    'Анна Ларк открыла старую карту на рассвете.',
    'Река шумела под окнами.',
    'Том Рид смотрел от двери.',
  ],
  2: [
    'Анна Ларк перешла мост до полудня.',
    'Вода поднялась к вечеру.',
    'Том Рид перешёл мост вместе с Анной.',
  ],
  3: ['Анна Ларк закрыла карту в последний раз.', 'Том Рид зажёг фонарь в башне.'],
};

const html = (paragraphs: string[]) => paragraphs.map((p) => `<p>${p}</p>`).join('');

type Mentions = {
  chapters: number[];
  first: number | null;
  perChapter: Record<string, number>;
  paragraphs: Record<string, number[]>;
  coPresence: Record<string, number[]>;
  stale: string[];
};

/** Присутствие по `CHAPTERS_EN`: абзацы — индексы `paragraphsOf`, соседи — все герои версии. */
const MENTIONS_EN: Record<string, Mentions> = {
  'anna-lark': {
    chapters: [1, 2, 3],
    first: 1,
    perChapter: { '1': 2, '2': 1, '3': 1 },
    paragraphs: { '1': [0, 2], '2': [1], '3': [1] },
    coPresence: {
      'tom-reed': [1, 2, 3],
      'mira-vale': [2],
      'ned-fox': [3],
      'sam-holt': [2],
      'lou-grey': [1],
    },
    stale: [],
  },
  'tom-reed': {
    chapters: [1, 2, 3],
    first: 1,
    perChapter: { '1': 1, '2': 1, '3': 1 },
    paragraphs: { '1': [1], '2': [1], '3': [0] },
    coPresence: {
      'anna-lark': [1, 2, 3],
      'mira-vale': [2],
      'ned-fox': [3],
      'sam-holt': [2],
      'lou-grey': [1],
    },
    stale: [],
  },
  'mira-vale': {
    chapters: [2],
    first: 2,
    perChapter: { '2': 1 },
    paragraphs: { '2': [2] },
    coPresence: { 'anna-lark': [2], 'tom-reed': [2], 'sam-holt': [2] },
    stale: [],
  },
  'ned-fox': {
    chapters: [3],
    first: 3,
    perChapter: { '3': 1 },
    paragraphs: { '3': [2] },
    coPresence: { 'anna-lark': [3], 'tom-reed': [3] },
    stale: [],
  },
  'sam-holt': {
    chapters: [2],
    first: 2,
    perChapter: { '2': 1 },
    paragraphs: { '2': [3] },
    coPresence: { 'anna-lark': [2], 'tom-reed': [2], 'mira-vale': [2] },
    stale: [],
  },
  'lou-grey': {
    chapters: [1],
    first: 1,
    perChapter: { '1': 1 },
    paragraphs: { '1': [3] },
    coPresence: { 'anna-lark': [1], 'tom-reed': [1] },
    stale: [],
  },
};

const MENTIONS_RU_ANNA: Mentions = {
  chapters: [1, 2, 3],
  first: 1,
  perChapter: { '1': 1, '2': 1, '3': 1 },
  paragraphs: { '1': [0], '2': [0], '3': [0] },
  coPresence: { 'tom-reed': [1, 2, 3] },
  stale: [],
};

/** Присутствие `ru` Тома по `CHAPTERS_RU`: последний абзац каждой главы. */
const MENTIONS_RU_TOM: Mentions = {
  chapters: [1, 2, 3],
  first: 1,
  perChapter: { '1': 1, '2': 1, '3': 1 },
  paragraphs: { '1': [2], '2': [2], '3': [1] },
  coPresence: { 'anna-lark': [1, 2, 3] },
  stale: [],
};

/** Ядро героя (`world-core.ts`): «Коротко», характер, путь, 3 цитаты дословно, 2 сцены. */
const coreBlocks = (quotes: [number, string][], scenes: [number, string][]) => ({
  character: 'Steady and curious; keeps her word.',
  arc: { from: 'A mapmaker at home', to: 'A guide across the river' },
  quotes: quotes.map(([chapter, text]) => ({ text, chapter, interpretation: 'What it shows.' })),
  scenes: scenes.map(([chapter, title]) => ({
    chapter,
    title,
    text: `${title} in chapter ${chapter}.`,
  })),
});

const QUOTES_EN: [number, string][] = [
  [1, 'Anna Lark opened the old map at dawn.'],
  [2, 'Anna Lark and Tom Reed crossed the bridge together.'],
  [3, 'Anna Lark closed the map for the last time.'],
];
const SCENES_EN: [number, string][] = [
  [1, 'The map'],
  [2, 'The bridge'],
];

type EntitySeed = {
  key: string;
  /**
   * Тип сущности; нет — герой `main`. Пара (`F08-8c`), место (`F08-12c`), предмет, понятие
   * и событие (`F08-13c`) — без роли.
   */
  type?: 'character' | 'pair' | 'place' | 'object' | 'term' | 'event';
  name: string;
  short: string | null;
  blocks: Record<string, unknown>;
  mentions: Mentions;
  hasCore: boolean;
  coreMissing: string[];
  isListed: boolean;
  isVisible?: boolean;
  isIndexable?: boolean;
  /** Текст модели прочитан (`readAt ≥ autoTextAt`); `false` — текст модели без отметки. */
  read?: boolean;
  /** Источники внешних блоков: без них импорт отбивает `critique`, `prototypes`, `adaptations`. */
  sources?: { title: string; url: string }[];
  /** Итог проверки точки реального места (`F08-12d`): литерал колонки `geo`, её пишет только сервер. */
  geo?: Record<string, unknown>;
};

/** Время текста модели и отметки «прочитано» — постоянное: повторный прогон сида ничего не сдвигает. */
const AUTO_TEXT_AT = new Date('2026-11-01T10:00:00.000Z');
const READ_AT = new Date('2026-11-01T11:00:00.000Z');

const ENTITIES_EN: EntitySeed[] = [
  {
    key: 'anna-lark',
    name: 'Anna Lark',
    short: 'A young mapmaker who leads the crossing.',
    blocks: {
      ...coreBlocks(QUOTES_EN, SCENES_EN),
      profile: { position: 'Mapmaker', relationToMain: 'The main heroine' },
      appearance: 'Tall, with ink on her fingers.',
      arc: {
        from: 'A mapmaker at home',
        to: 'A guide across the river',
        stages: [
          { title: 'The map', text: 'She reads the signs of the flood.', chapter: 1 },
          { title: 'The bridge', text: 'She leads the crossing.', chapter: 2 },
          { title: 'The end', text: 'She closes the map.', chapter: 3 },
        ],
      },
      // «Полный» герой — все блоки страницы героя (`product.md` §5): кто говорит в цитате,
      // экранизации и внешние блоки с источниками. Абзац сцены не пишется: его считает выдача
      // из `MENTIONS_EN` (`F08-10a`) - у сцен глав 1 и 2 это абзацы 1 и 2.
      quotes: QUOTES_EN.map(([chapter, text], i) => ({
        text,
        chapter,
        interpretation: 'What it shows.',
        ...(i === 1 ? { speakerKey: 'tom-reed' } : {}),
      })),
      scenes: SCENES_EN.map(([chapter, title]) => ({
        chapter,
        title,
        text: `${title} in chapter ${chapter}.`,
      })),
      relations: [{ to: 'tom-reed', label: 'Friend and fellow traveller' }],
      adaptations: [
        {
          title: 'World Acceptance (service film)',
          year: 2001,
          actor: 'Service Actor',
          differences: 'Service text: the crossing happens at night.',
        },
      ],
      critique: 'Service text: critics read her as a figure of foresight.',
      prototypes: 'Service text: no known prototype.',
      faq: [{ question: 'Who is Anna Lark?', answer: 'The mapmaker who leads the crossing.' }],
    },
    sources: [{ title: 'Service source', url: 'https://example.com/world-acceptance' }],
    mentions: MENTIONS_EN['anna-lark'],
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
  {
    key: 'tom-reed',
    name: 'Tom Reed',
    short: 'A lamplighter who follows Anna.',
    blocks: coreBlocks(
      [
        [1, 'Tom Reed watched from the door.'],
        [2, 'Anna Lark and Tom Reed crossed the bridge together.'],
        [3, 'Tom Reed lit the lamp in the tower.'],
      ],
      [
        [1, 'The door'],
        [3, 'The lamp'],
      ],
    ),
    mentions: MENTIONS_EN['tom-reed'],
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
  {
    key: 'mira-vale',
    name: 'Mira Vale',
    short: 'She waits on the far bank.',
    blocks: coreBlocks(
      [
        [2, 'Mira Vale waited on the far bank.'],
        [2, 'The river rose before noon.'],
        [1, 'Anna Lark said the river would rise.'],
      ],
      [
        [2, 'The bank'],
        [2, 'The flood'],
      ],
    ),
    mentions: MENTIONS_EN['mira-vale'],
    hasCore: true,
    coreMissing: [],
    isListed: true,
    isIndexable: false,
  },
  {
    key: 'ned-fox',
    name: 'Ned Fox',
    short: 'The keeper of the keys.',
    blocks: coreBlocks(
      [
        [3, 'Ned Fox kept the keys.'],
        [3, 'Tom Reed lit the lamp in the tower.'],
        [1, 'Tom Reed watched from the door.'],
      ],
      [
        [3, 'The keys'],
        [3, 'The tower'],
      ],
    ),
    mentions: MENTIONS_EN['ned-fox'],
    hasCore: true,
    coreMissing: [],
    isListed: false,
    isVisible: false,
  },
  {
    key: 'sam-holt',
    name: 'Sam Holt',
    short: 'He counts the boats.',
    blocks: coreBlocks(
      [
        [2, 'Sam Holt counted the boats.'],
        [2, 'The river rose before noon.'],
        [1, 'Tom Reed watched from the door.'],
      ],
      [
        [2, 'The boats'],
        [2, 'The noon'],
      ],
    ),
    mentions: MENTIONS_EN['sam-holt'],
    hasCore: true,
    coreMissing: [],
    isListed: false,
    read: false,
  },
  {
    key: 'lou-grey',
    name: 'Lou Grey',
    short: 'She sings in the yard.',
    blocks: {
      character: 'Cheerful.',
      arc: { from: 'A singer', to: 'A singer' },
    },
    mentions: MENTIONS_EN['lou-grey'],
    hasCore: false,
    coreMissing: ['quotes', 'scenes'],
    isListed: false,
  },
  {
    // Пара (`F08-8c`): общие главы — `coPresence` Анны с Томом. Оба героя на сайте, рубильник пар
    // включён (`F08-8c-2`, решение арбитра `F08 | F08-8c-1` R2): `isListed` — true, как у героев.
    key: 'anna-lark--tom-reed',
    type: 'pair',
    name: 'Anna Lark and Tom Reed',
    short: 'The mapmaker and the lamplighter who cross the river together.',
    blocks: {
      compare: [
        ['Work', 1, 1],
        ['At the bridge', 2, 2],
        ['At the end', 3, 3],
        ['Who leads', 2, 1],
      ].map(([feature, chapterA, chapterB]) => ({
        feature,
        a: `Anna: ${String(feature)}.`,
        chapterA,
        b: `Tom: ${String(feature)}.`,
        chapterB,
      })),
      bonds: 'Service text: the crossing binds them.',
      differences: 'Service text: she reads the map, he keeps the light.',
      quotes: [
        {
          text: 'He never let the lamp go out',
          chapter: 3,
          speakerKey: 'anna-lark',
          aboutKey: 'tom-reed',
          interpretation: 'What it shows.',
        },
      ],
      conclusion: 'Service text: one guides, the other lights the way.',
      faq: [
        { question: 'Who leads the crossing?', answer: 'Anna Lark, with Tom Reed beside her.' },
      ],
    },
    mentions: {
      chapters: [1, 2, 3],
      first: 1,
      perChapter: {},
      // Абзацы пары - объединение абзацев Анны и Тома по общим главам (`pairMentions`, F08-10a).
      paragraphs: { '1': [0, 1, 2], '2': [1], '3': [0, 1] },
      coPresence: {},
      stale: [],
    },
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
  {
    // Место (`F08-12c`): ядро — «Коротко», вид, значение, 2 сцены с главой, присутствие. Название
    // стоит в абзаце 4 глав 1 и 3.
    key: 'salt-quay',
    type: 'place',
    name: 'Salt Quay',
    short: 'The harbour where the boats wait for the river.',
    blocks: {
      kind: 'fictional',
      location: 'Below the bridge, on the near bank',
      significance: 'Service text: the crossing starts and ends here.',
      description: 'Service text: grey boards and tarred rope.',
      scenes: [
        { chapter: 1, title: 'The boats', text: 'The boats wait at the quay.' },
        { chapter: 3, title: 'The empty quay', text: 'Nobody is left by night.' },
      ],
      quotes: [
        {
          text: 'Salt Quay stood empty by night.',
          chapter: 3,
          interpretation: 'What it shows.',
        },
      ],
      faq: [{ question: 'Is Salt Quay a real place?', answer: 'No, it is invented for the book.' }],
    },
    mentions: {
      chapters: [1, 3],
      first: 1,
      perChapter: { '1': 1, '3': 1 },
      paragraphs: { '1': [4], '3': [4] },
      // Совместное присутствие считается только у героев (`countWorldMentions`).
      coPresence: {},
      stale: [],
    },
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
  {
    // Реальное место (`F08-12d`): ядро как у `salt-quay`, номер Wikidata и проверенная точка.
    // Название стоит в последних абзацах глав 2 и 3.
    key: 'london',
    type: 'place',
    name: 'London',
    short: 'The city the river runs to.',
    blocks: {
      kind: 'real',
      location: 'Downriver, on the Thames',
      significance: 'Service text: the flood reaches the city.',
      description: 'Service text: bridges and towers.',
      wikidataId: 'Q84',
      scenes: [
        { chapter: 2, title: 'The flood', text: 'The river rises in the city.' },
        { chapter: 3, title: 'The keys', text: 'The keys of the city are kept.' },
      ],
      quotes: [
        {
          text: 'The flood reached London by night.',
          chapter: 2,
          interpretation: 'What it shows.',
        },
      ],
    },
    mentions: {
      chapters: [2, 3],
      first: 2,
      perChapter: { '2': 1, '3': 1 },
      paragraphs: { '2': [4], '3': [5] },
      coPresence: {},
      stale: [],
    },
    hasCore: true,
    coreMissing: [],
    isListed: true,
    // Отпечаток `geoFingerprint` входа {Q84, en, [London]}; тот же отпечаток выдача считает
    // по текущим названиям - иначе точки нет (`publicPoint`). Сверяет `test/seed-dataset.e2e-spec.ts`.
    geo: {
      wikidataId: 'Q84',
      checkedFor: '{"language":"en","names":["london"],"wikidataId":"Q84"}',
      language: 'en',
      checkedAt: '2026-11-01T10:00:00.000Z',
      point: { lat: 51.507222222, lng: -0.1275 },
      reason: null,
    },
  },
  {
    // Предмет (`F08-13c`): ядро — «Коротко», значение, присутствие. Название — в последнем абзаце
    // главы 2.
    key: 'brass-compass',
    type: 'object',
    name: 'Brass Compass',
    short: 'The compass Anna Lark carries across the river.',
    blocks: {
      significance: 'Service text: it keeps the crossing on course.',
      // Связь с героем сида (Q5): блок «Связи» на странице предмета есть и на 375 px.
      characterKeys: ['anna-lark'],
      description: 'Service text: brass case, cracked glass.',
      quotes: [
        {
          text: 'The Brass Compass pointed downriver.',
          chapter: 2,
          interpretation: 'What it shows.',
        },
      ],
      faq: [{ question: 'Whose compass is it?', answer: 'It belongs to the mapmaker.' }],
    },
    mentions: {
      chapters: [2],
      first: 2,
      perChapter: { '2': 1 },
      paragraphs: { '2': [5] },
      coPresence: {},
      stale: [],
    },
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
  {
    // Понятие (`F08-13c`): ядро — «Коротко» и присутствие; строка глоссария со ссылкой на страницу.
    // Название — в последнем абзаце главы 1.
    key: 'high-water',
    type: 'term',
    name: 'High Water',
    short: 'The yearly flood the town waits for.',
    blocks: {
      significance: 'Service text: the rule the whole town lives by.',
      quotes: [
        { text: 'They called it High Water.', chapter: 1, interpretation: 'What it shows.' },
      ],
    },
    mentions: {
      chapters: [1],
      first: 1,
      perChapter: { '1': 1 },
      paragraphs: { '1': [5] },
      coPresence: {},
      stale: [],
    },
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
  {
    // Событие (`F08-13c`): ядро — «Коротко» без исхода, значение, сцены с главой. Название в тексте
    // не встречается: главы события — главы его сцен (`eventMentions`, R2).
    key: 'night-crossing',
    type: 'event',
    name: 'Night Crossing',
    short: 'Anna Lark leads the town over the bridge.',
    blocks: {
      significance: 'Service text: the crossing ends with the map closed for good.',
      characterKeys: ['anna-lark'],
      scenes: [
        { chapter: 2, title: 'The bridge', text: 'They cross before noon.' },
        { chapter: 3, title: 'The last map', text: 'The map is closed.' },
      ],
    },
    mentions: {
      chapters: [2, 3],
      first: 2,
      perChapter: {},
      paragraphs: {},
      coPresence: {},
      stale: [],
    },
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
];

const ENTITIES_RU: EntitySeed[] = [
  {
    key: 'anna-lark',
    name: 'Анна Ларк',
    short: 'Молодая картографка, которая ведёт переправу.',
    blocks: {
      character: 'Спокойная и любопытная.',
      quotes: [
        {
          text: 'Анна Ларк открыла старую карту на рассвете.',
          chapter: 1,
          interpretation: 'Начало.',
        },
        { text: 'Анна Ларк перешла мост до полудня.', chapter: 2, interpretation: 'Переправа.' },
        { text: 'Анна Ларк закрыла карту в последний раз.', chapter: 3, interpretation: 'Конец.' },
      ],
      scenes: [
        { chapter: 1, title: 'Карта', text: 'Она читает знаки паводка.' },
        { chapter: 2, title: 'Мост', text: 'Она ведёт переправу.' },
      ],
      // Полный герой и на `ru` (`F08-15`): все блоки страницы героя, связь - с `ru` Томом Ридом.
      // Этапы пути - в главах версии 1-3, ядро прежнее.
      profile: { position: 'Картографка', relationToMain: 'Главная героиня' },
      appearance: 'Высокая, с чернилами на пальцах.',
      arc: {
        from: 'Картографка дома',
        to: 'Проводница через реку',
        stages: [
          { title: 'Карта', text: 'Она читает знаки паводка.', chapter: 1 },
          { title: 'Мост', text: 'Она ведёт переправу.', chapter: 2 },
          { title: 'Конец', text: 'Она закрывает карту.', chapter: 3 },
        ],
      },
      adaptations: [
        {
          title: 'Приёмка мира книги (служебный фильм)',
          year: 2001,
          actor: 'Служебная актриса',
          differences: 'Служебный текст: переправа идёт ночью.',
        },
      ],
      critique: 'Служебный текст: критики видят в ней образ предвидения.',
      prototypes: 'Служебный текст: прототип неизвестен.',
      faq: [{ question: 'Кто такая Анна Ларк?', answer: 'Картографка, которая ведёт переправу.' }],
      relations: [{ to: 'tom-reed', label: 'Друг и спутник' }],
    },
    sources: [{ title: 'Служебный источник', url: 'https://example.com/world-acceptance' }],
    mentions: MENTIONS_RU_ANNA,
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
  {
    // Видимый `ru` сосед Анны (`F08-15`): «Отношения» и «Дальше» на `ru`-странице героини.
    key: 'tom-reed',
    name: 'Том Рид',
    short: 'Фонарщик, который идёт за Анной.',
    blocks: {
      character: 'Молчаливый и надёжный.',
      arc: { from: 'Фонарщик у двери', to: 'Хранитель огня в башне' },
      quotes: [
        { text: 'Том Рид смотрел от двери.', chapter: 1, interpretation: 'Начало.' },
        { text: 'Том Рид перешёл мост вместе с Анной.', chapter: 2, interpretation: 'Переправа.' },
        { text: 'Том Рид зажёг фонарь в башне.', chapter: 3, interpretation: 'Конец.' },
      ],
      scenes: [
        { chapter: 1, title: 'Дверь', text: 'Он смотрит, как уходит Анна.' },
        { chapter: 3, title: 'Фонарь', text: 'Он зажигает огонь в башне.' },
      ],
    },
    mentions: MENTIONS_RU_TOM,
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
];

/** Книга мира с `noindex`: одна страница героя, тот же текст, что у `en` основной книги. */
const ENTITIES_NOINDEX: EntitySeed[] = [
  {
    ...ENTITIES_EN[0],
    mentions: {
      ...MENTIONS_EN['anna-lark'],
      coPresence: {},
    },
    blocks: {
      ...ENTITIES_EN[0].blocks,
      relations: null,
      // В книге с `noindex` одна сущность: «кто говорит» ссылался бы на героя, которого в версии нет.
      quotes: QUOTES_EN.map(([chapter, text]) => ({
        text,
        chapter,
        interpretation: 'What it shows.',
      })),
    },
  },
];

/**
 * Книга, где сущности мира есть, но ни одна не публична (`isVisible=false`): `/wiki` — 404, кнопки
 * «Мир книги» нет (`product.md` §4, §19 п.6).
 */
const ENTITIES_HIDDEN: EntitySeed[] = [
  {
    ...ENTITIES_EN[0],
    mentions: { ...MENTIONS_EN['anna-lark'], coPresence: {} },
    blocks: ENTITIES_NOINDEX[0].blocks,
    isListed: false,
    isVisible: false,
  },
];

/**
 * Ключ пункта с главой в `mentions.stale` - копия `worldItemKey` (`src/modules/book-world/
 * world-quote-check.ts`): вид, глава, заголовок, текст через `\u001f`. `src/` сиду недоступен;
 * равенство с подсчётом держит `test/seed-dataset.e2e-spec.ts`.
 */
const staleKey = (kind: 'quotes' | 'scenes', chapter: number, title: string, text: string) =>
  [kind, chapter, title, text].join('\u001f');

/**
 * Книга без глав (`F08-15`, как `no-chapters` у анализа): у героя весь текст ядра, «прочитано»
 * и «показывать», но присутствия нет - глав нет. Ядра нет (цитаты и сцены ссылаются на главы,
 * которых нет, - все в `stale`), страницы нет, `/wiki` - 404.
 */
const NOCHAPTERS_BLOCKS = coreBlocks(QUOTES_EN, SCENES_EN);
const ENTITIES_NOCHAPTERS: EntitySeed[] = [
  {
    key: 'anna-lark',
    name: 'Anna Lark',
    short: 'A young mapmaker who leads the crossing.',
    blocks: NOCHAPTERS_BLOCKS,
    mentions: {
      chapters: [],
      first: null,
      perChapter: {},
      paragraphs: {},
      coPresence: {},
      stale: [
        ...NOCHAPTERS_BLOCKS.quotes.map((q) => staleKey('quotes', q.chapter, '', q.text)),
        ...NOCHAPTERS_BLOCKS.scenes.map((s) => staleKey('scenes', s.chapter, s.title, s.text)),
      ].sort(),
    },
    hasCore: false,
    coreMissing: ['quotes', 'scenes', 'mentions'],
    isListed: false,
  },
];

/** Номера глав длинной книги: 1-4 и 6-26, номера 5 нет - 25 глав. */
const WORLD_LONG_CHAPTER_NUMBERS: number[] = Array.from({ length: 26 }, (_, i) => i + 1).filter(
  (n) => n !== 5,
);
/** Глава длинной книги без героя `kit-moss`. */
const WORLD_LONG_ABSENT = 13;
/** Первые абзацы глав с цитатами `kit-moss`; в остальных главах - `Kit Moss walked the coast road, day N.` */
const LONG_QUOTE_LINES: Record<number, string> = {
  1: 'Kit Moss left the lighthouse at first light.',
  14: 'Kit Moss came back after the storm.',
  26: 'Kit Moss lit the lamp one last time.',
};

/** Абзацы глав длинной книги: герой - в абзаце 0 каждой главы, кроме 13. */
const CHAPTERS_LONG: Record<number, string[]> = Object.fromEntries(
  WORLD_LONG_CHAPTER_NUMBERS.map((n) => [
    n,
    [
      n === WORLD_LONG_ABSENT
        ? 'The storm kept everyone indoors.'
        : (LONG_QUOTE_LINES[n] ?? `Kit Moss walked the coast road, day ${n}.`),
      'The gulls followed the boat.',
    ],
  ]),
);

const LONG_KIT_CHAPTERS = WORLD_LONG_CHAPTER_NUMBERS.filter((n) => n !== WORLD_LONG_ABSENT);

const ENTITIES_LONG: EntitySeed[] = [
  {
    key: 'kit-moss',
    name: 'Kit Moss',
    short: 'A lighthouse keeper who walks the coast.',
    blocks: {
      ...coreBlocks(
        [
          [1, LONG_QUOTE_LINES[1]],
          [14, LONG_QUOTE_LINES[14]],
          [26, LONG_QUOTE_LINES[26]],
        ],
        [
          [1, 'The lighthouse'],
          [14, 'The storm'],
        ],
      ),
      character: 'Patient and stubborn; never misses a night.',
      arc: { from: 'A keeper who leaves the lamp', to: 'A keeper who comes back to it' },
    },
    mentions: {
      chapters: LONG_KIT_CHAPTERS,
      first: 1,
      perChapter: Object.fromEntries(LONG_KIT_CHAPTERS.map((n) => [String(n), 1])),
      paragraphs: Object.fromEntries(LONG_KIT_CHAPTERS.map((n) => [String(n), [0]])),
      // Герой в версии один - соседей нет.
      coPresence: {},
      stale: [],
    },
    hasCore: true,
    coreMissing: [],
    isListed: true,
  },
];

/**
 * Пересказ `en` основной книги (`F08-15`): rich HTML, как у `seed-summaries.ts`. Имена - для ссылок
 * на мир из пересказа: в первом абзаце `Anna Lark` дважды, цитата (`blockquote`) и заголовок раздела
 * с `Anna Lark`, `Tom Reed` - в обычном абзаце, `Lou Grey`, `Sam Holt`, `Ned Fox` - текстом в абзацах.
 */
export const WORLD_SUMMARY_EN = {
  summary: [
    '<h2>Anna Lark and the old map</h2>',
    '<p>Anna Lark opens the old map at dawn, and by noon Anna Lark knows the river will rise.</p>',
    // Цитата - первым упоминанием Тома: без правила «в цитате ссылки нет» ссылка встала бы здесь,
    // а не в абзаце ниже (у Анны цитата шла бы вторым упоминанием и правила не проверяла).
    '<blockquote><p>Tom Reed said the lamp would hold.</p></blockquote>',
    '<p>Tom Reed watches from the door and later lights the lamp in the tower.</p>',
    '<p>Lou Grey sings in the yard while Sam Holt counts the boats.</p>',
    '<p>Ned Fox keeps the keys until the town is safe.</p>',
  ].join(''),
  sections: [
    {
      title: 'Part 1',
      text: '<p>Anna Lark and Tom Reed cross the bridge before noon.</p>',
      readerChapter: 2,
    },
  ],
} as const;

/** Принятая иллюстрация героя основной книги (`F08-15`): файл и размеры. */
export const WORLD_ACCEPTANCE_IMAGE = {
  key: 'anna-lark',
  mediaKey: 'world-acceptance/anna-lark.png',
  url: 'https://example.com/world-acceptance/anna-lark.png',
  width: 600,
  height: 800,
} as const;

type WorldSeedVersion = {
  language: Language;
  chapters: Record<number, string[]>;
  entities: EntitySeed[];
  /** Номера аудиоглав: «Слушать» у сцены есть только при аудиоглаве того же номера (Q6). */
  audioChapters?: number[];
  /** Пересказ версии (`F08-15`); нет - пересказа и разделов у версии нет. */
  summary?: typeof WORLD_SUMMARY_EN;
};

/** Набор приёмки: книга, её версии, `noindex` книги. Его же читает `test/seed-dataset.e2e-spec.ts`. */
export function worldAcceptanceBooks(): {
  slug: string;
  noindex: boolean;
  versions: WorldSeedVersion[];
}[] {
  return [
    {
      slug: WORLD_ACCEPTANCE.book,
      noindex: false,
      versions: [
        // Аудио только у главы 1: сцена главы 1 — со «Слушать», главы 2 — без (решение арбитра Q6).
        {
          language: Language.en,
          chapters: CHAPTERS_EN,
          entities: ENTITIES_EN,
          audioChapters: [1],
          summary: WORLD_SUMMARY_EN,
        },
        { language: Language.ru, chapters: CHAPTERS_RU, entities: ENTITIES_RU },
      ],
    },
    {
      slug: WORLD_ACCEPTANCE.noindex,
      noindex: true,
      versions: [{ language: Language.en, chapters: CHAPTERS_EN, entities: ENTITIES_NOINDEX }],
    },
    {
      slug: WORLD_ACCEPTANCE.hidden,
      noindex: false,
      versions: [{ language: Language.en, chapters: CHAPTERS_EN, entities: ENTITIES_HIDDEN }],
    },
    {
      slug: WORLD_ACCEPTANCE.nochapters,
      noindex: false,
      versions: [{ language: Language.en, chapters: {}, entities: ENTITIES_NOCHAPTERS }],
    },
    {
      slug: WORLD_ACCEPTANCE.long,
      noindex: false,
      versions: [{ language: Language.en, chapters: CHAPTERS_LONG, entities: ENTITIES_LONG }],
    },
  ];
}

const json = (value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull =>
  value === null || value === undefined ? Prisma.DbNull : (value as Prisma.InputJsonValue);

function entityData(e: EntitySeed) {
  const read = e.read ?? true;
  return {
    type: e.type ?? 'character',
    name: e.name,
    role: e.type && e.type !== 'character' ? null : 'main',
    short: e.short,
    aliases: Prisma.DbNull,
    aliasExclusions: Prisma.DbNull,
    blocks: json(e.blocks),
    sources: json(e.sources ?? null),
    mentions: json(e.mentions),
    geo: json(e.geo ?? null),
    mentionsAt: AUTO_TEXT_AT,
    mentionChapters: e.mentions.chapters.length,
    mentionFirst: e.mentions.first,
    hasCore: e.hasCore,
    coreMissing: e.coreMissing,
    isListed: e.isListed,
    isVisible: e.isVisible ?? true,
    isIndexable: e.isIndexable ?? true,
    autoTextAt: AUTO_TEXT_AT,
    readAt: read ? READ_AT : null,
    firstPublishedAt: e.isListed ? READ_AT : null,
  };
}

export async function seedWorldAcceptance(
  prisma: PrismaClient,
  ensureRights: EnsureRights,
): Promise<void> {
  for (const bookSeed of worldAcceptanceBooks()) {
    const rights = await upsertAcceptanceBook(prisma, ensureRights, bookSeed.slug, {
      title: 'World Acceptance',
      summaryRu: 'Служебная книга приёмки мира книги',
    });
    await prisma.$transaction(
      async (tx) => {
        await pruneAcceptanceVersions(
          tx,
          rights.bookId,
          bookSeed.versions.map((v) => v.language),
        );
        for (const seedVersion of bookSeed.versions) {
          const words = wordsOf(seedVersion.language);
          const version = await upsertAcceptanceVersion(tx, rights, {
            slug: bookSeed.slug,
            language: seedVersion.language,
            title: words.title,
            description: words.description,
          });
          await seedSeoRobots(tx, version, bookSeed.noindex);
          await upsertAcceptanceChapters(
            tx,
            version.id,
            Object.keys(seedVersion.chapters).map(Number),
            (number) => ({
              title: `${words.chapter} ${number}`,
              content: html(seedVersion.chapters[number]),
            }),
          );
          const audio = seedVersion.audioChapters ?? [];
          await tx.audioChapter.deleteMany({
            where: { bookVersionId: version.id, number: { notIn: audio } },
          });
          for (const number of audio) {
            const chapter = {
              title: `${words.chapter} ${number}`,
              audioUrl: `https://example.com/world-acceptance/${seedVersion.language}/${number}.mp3`,
              duration: 60,
            };
            await tx.audioChapter.upsert({
              where: { bookVersionId_number: { bookVersionId: version.id, number } },
              update: chapter,
              create: { ...chapter, bookVersionId: version.id, number },
              select: { id: true },
            });
          }
          // Набор — вся правда о мире версии: сущности вне набора снимаются, очередь пересчёта
          // пуста (литералы уже равны подсчёту).
          await tx.bookWorldEntity.deleteMany({
            where: {
              bookVersionId: version.id,
              key: { notIn: seedVersion.entities.map((e) => e.key) },
            },
          });
          await seedWorldSummary(tx, version.id, seedVersion.summary);
          await tx.worldMentionsPending.deleteMany({ where: { bookVersionId: version.id } });
          for (const e of seedVersion.entities) {
            const data = entityData(e);
            await tx.bookWorldEntity.upsert({
              where: { bookVersionId_key: { bookVersionId: version.id, key: e.key } },
              update: { ...data, updatedAt: READ_AT },
              create: { ...data, bookVersionId: version.id, key: e.key, updatedAt: READ_AT },
              select: { id: true },
            });
          }
        }
        await seedWorldImage(tx, rights.bookId, bookSeed.slug === WORLD_ACCEPTANCE.book);
      },
      { timeout: 60_000, maxWait: 15_000 },
    );
  }
}

/**
 * Пересказ версии мира (`F08-15`): общая запись пересказа приёмки (`upsertAcceptanceSummary`), даты
 * постоянные. Набор - вся правда о пересказе: разбор и темы сбрасываются, нет пересказа в наборе -
 * строки версии снимаются.
 */
async function seedWorldSummary(
  tx: Prisma.TransactionClient,
  bookVersionId: string,
  seed: WorldSeedVersion['summary'],
): Promise<void> {
  await upsertAcceptanceSummary(
    tx,
    bookVersionId,
    seed
      ? {
          summary: seed.summary,
          brief: null,
          briefHasText: false,
          updatedAt: READ_AT,
          resetAnalysis: true,
        }
      : null,
    (seed?.sections ?? []).map((section) => ({ ...section, updatedAt: READ_AT, movedAt: null })),
  );
}

/**
 * Принятая иллюстрация `anna-lark` основной книги (`F08-15`): файл по постоянному ключу и строка
 * книги по `(bookId, key)` с `imageReadAt`. У прочих книг набора строк иллюстраций нет - снимаются.
 */
async function seedWorldImage(
  tx: Prisma.TransactionClient,
  bookId: string,
  withImage: boolean,
): Promise<void> {
  if (!withImage) {
    await tx.bookWorldImage.deleteMany({ where: { bookId } });
    return;
  }
  const file = {
    url: WORLD_ACCEPTANCE_IMAGE.url,
    contentType: 'image/png',
    width: WORLD_ACCEPTANCE_IMAGE.width,
    height: WORLD_ACCEPTANCE_IMAGE.height,
    isDeleted: false,
    deletedAt: null,
  };
  const media = await tx.mediaAsset.upsert({
    where: { key: WORLD_ACCEPTANCE_IMAGE.mediaKey },
    update: file,
    create: { ...file, key: WORLD_ACCEPTANCE_IMAGE.mediaKey },
    select: { id: true },
  });
  await tx.bookWorldImage.deleteMany({
    where: { bookId, key: { not: WORLD_ACCEPTANCE_IMAGE.key } },
  });
  const row = {
    entityType: 'character' as const,
    imageMediaId: media.id,
    imageReadAt: READ_AT,
    pendingMediaId: null,
    operationId: null,
  };
  await tx.bookWorldImage.upsert({
    where: { bookId_key: { bookId, key: WORLD_ACCEPTANCE_IMAGE.key } },
    update: row,
    create: { ...row, bookId, key: WORLD_ACCEPTANCE_IMAGE.key },
    select: { id: true },
  });
}
