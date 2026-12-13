import { Language, SeoTarget } from '@prisma/client';
import { LANGUAGE_NAMES, shapedRequest, ShapedRequest } from '../dossier/dossier.prompts';
import type { Shape } from '../dossier/dossier.format';
import { fenceAll, FENCE_RULE } from '../fenced-data';
import { SEO_EXCLUDE_FOREIGN_WORK, SEO_EXCLUDE_OFFTOPIC } from '../../seo-core/seo-distribute';
import { SEO_EXPAND_MAX } from './seo-core-write.constants';

/**
 * Промпты хода «Build SEO core» (`F09-3`, `tech.md` §4 шаги 2 и 5): на английском, язык версии —
 * параметром; данные книги — огороженными блоками (`fenceAll`), а не инструкцией. Эталоны на ru и en —
 * `books-app-docs/features/F09-seo-core/prompts/`.
 */

/** Данные книги для расширения: название, автор, годы, герои с формами имени, темы анализа. */
export interface SeoExpandInput {
  language: Language;
  title: string;
  altTitles: readonly string[];
  author: string;
  year: number | null;
  characters: ReadonlyArray<{ name: string; forms: readonly string[] }>;
  themes: readonly string[];
  /** Фразы затравки шаблонами: модель их не повторяет. */
  seeds: readonly string[];
}

const NONE = 'NONE';

const listOrNone = (items: readonly string[]): string =>
  items.length === 0 ? NONE : items.join('\n');

export const SEO_EXPAND_SHAPE: Shape = { object: { queries: { array: 'string' } } };

/** Стадия `seo_core_expand`: запросы, которые набирают читатели, на языке версии (до 300). */
export function seoExpandRequest(input: SeoExpandInput): ShapedRequest {
  const language = `${LANGUAGE_NAMES[input.language]} (language code "${input.language}")`;
  const [book, characters, themes, seeds] = fenceAll([
    [
      'BOOK',
      [
        `title: ${input.title}`,
        `other titles: ${input.altTitles.length === 0 ? NONE : input.altTitles.join('; ')}`,
        `author: ${input.author}`,
        `first published: ${input.year ?? NONE}`,
      ].join('\n'),
    ],
    [
      'CHARACTERS',
      listOrNone(
        input.characters.map((hero) => `${hero.name}: ${hero.forms.join(', ') || hero.name}`),
      ),
    ],
    ['THEMES', listOrNone(input.themes)],
    ['SEEDS', listOrNone(input.seeds)],
  ]);
  const system =
    `You collect the search queries that real readers, school and university students type in ` +
    `${language} about one book, for a website that has the text of the book, its summary, its ` +
    `analysis and pages about its characters. Propose up to ${SEO_EXPAND_MAX} queries that people ` +
    'actually type into a search engine: short, lowercase, the way they are typed, in that language ' +
    'only. Cover the book as a whole (title, title with author, reviews, what it is about), the ' +
    'plot and chapters, the analysis (themes, meaning, symbols, quotes, essays), the characters ' +
    '(by the name forms given), and the questions readers ask (why, how does it end, how many ' +
    'pages, when was it written). Every query is a complete phrase that makes sense on its own - ' +
    'never a phrase cut off in the middle ("is it related to", "can one call it"). Use the themes of the analysis as material for queries, not as ' +
    'queries word for word. Do not repeat the queries of the SEEDS block. No piracy: no "download", ' +
    'no file formats (fb2, epub, pdf, txt), no "torrent". No queries about other books with the ' +
    'same title, and no invented facts. ' +
    FENCE_RULE;
  return shapedRequest('seo_core_expand', SEO_EXPAND_SHAPE, [
    { role: 'system', content: system },
    {
      role: 'user',
      content:
        `The book is in the ${book.name} block, its characters with the forms of their names in ` +
        `the ${characters.name} block, the themes of its analysis in the ${themes.name} block and ` +
        `the queries already collected in the ${seeds.name} block.\n${book.block}\n\n` +
        `${characters.block}\n\n${themes.block}\n\n${seeds.block}`,
    },
  ]);
}

/**
 * Разделы, которые модель может назвать: все, кроме `excluded` (исключает `exclude`) и `main_meta` —
 * пятёрку меты даёт только правило 7 кода (решение `F09 | F09-3 круг 2` R3), в тексте промпта её нет.
 * `main_meta` из ответа модели — неизвестный раздел: `target: null` (`verdictOf`).
 */
export const SEO_MODEL_TARGETS = Object.values(SeoTarget).filter(
  (t): t is Exclude<SeoTarget, 'excluded' | 'main_meta'> => t !== 'excluded' && t !== 'main_meta',
);

/**
 * Поля разметки — строки, а не перечисления (ревью `F09-3` круг 1): неизвестный раздел или намерение
 * не роняет пакет повтором и отказом формы, а разбирается кодом — `main_description`, запрос не
 * теряется (`tech.md` §4 шаг 5, решение `F09 | F09-3` Q5). Допустимые значения — в тексте промпта.
 */
export const SEO_CLASSIFY_SHAPE: Shape = {
  object: {
    items: {
      array: {
        object: {
          n: 'int',
          tier: 'string',
          exclude: 'string',
          target: 'string',
          intent: 'string',
          entity: 'string',
        },
      },
    },
  },
};

export interface SeoClassifyInput {
  language: Language;
  title: string;
  altTitles: readonly string[];
  author: string;
  /** Сущности мира версии: ключ, вид, имя. */
  entities: ReadonlyArray<{ key: string; type: string; name: string }>;
  /**
   * Строки пакета: номер в пакете с 1, фраза, пометка «проверить на чужое произведение» и раздел
   * страницы, на которой запрос показывался в GSC (решение `F09 | F09-4 круг 5` X1).
   */
  queries: ReadonlyArray<SeoClassifyQuery>;
}

export interface SeoClassifyQuery {
  n: number;
  phrase: string;
  check: boolean;
  /** Раздел страницы с наибольшими показами в GSC — подсказка, решает модель. */
  page?: string | null;
}

/** Строка запроса в блоке данных: номер, пометки проверки и страницы GSC, фраза. */
const classifyLine = (q: SeoClassifyQuery): string =>
  `${q.n}${q.check ? ' [check]' : ''}${q.page ? ` [gsc: ${q.page}]` : ''}: ${q.phrase}`;

/**
 * Описание пометки GSC — только когда она в пакете есть: без GSC запрос разметки байт-в-байт
 * прежний (замер F09-3 27/30 остаётся в силе).
 */
const GSC_HINT_RULE =
  'Queries marked [gsc: <target>] already get search impressions on that page of the site: ' +
  'take it as a hint, not an order - choose the target by the meaning of the query. ';

/**
 * Второстепенный герой без своей сущности — без ключа (F09-5, product.md §3 п.5): ключ главного героя,
 * с которым он связан, ведёт запрос на чужую страницу. Экспорт — для теста текста промпта.
 */
export const MINOR_CHARACTER_RULE =
  'A key belongs only to the character or thing it names. A query about a minor character who has ' +
  'no key of their own - a relative, bride, servant or subordinate of a main character, or someone ' +
  'named only by a post or title - gets entity "", never the key of the main character they are ' +
  'linked to. ';

/**
 * Безымянный предмет, вещество или эпизод без ключа — не страница мира (`F09-9`, калибровка: «нож»,
 * «шрам», «китайская ширма» уходили в `world`). Названное место или предмет остаются `entity ""`:
 * у свежего перевода сущностей ещё нет, и его страница берёт эти строки (`F09-9` п.10).
 */
export const KEYLESS_THING_RULE =
  'An ordinary object, room, place, substance or episode of the plot that has no key and no proper name ' +
  'is never "world" or "world_entity": put a detail of the plot in "summary", a symbol or theme ' +
  'in "analysis", a question in "main_faq". ';

/**
 * Мусор, который модель оставляла в ядре (`F09-9`, выгрузка владельца 13.12.2026): чужое слово
 * внутри запроса («портрет дориана грея homosexual подтекст», «… цитаты basil»), название на двух
 * языках подряд, искажённое название («the picture of dorian and gray»). Не мусор (ревью круг 1): падежная
 * форма названия («краткое содержание портрета дориана грея»), название книги на любом языке («the great
 * gatsby resumen» — в BOOK его может не быть), имя автора, слово, которое язык берёт как есть
 * («leer online» шаблона es; «pdf» — пиратский маркер, его исключает код раньше). Имя героя чужим
 * алфавитом в запросе («… цитаты basil» в ru) — мусор:
 * мира на проде нет, и сверка с блоком ENTITIES его бы не поймала.
 */
export const JUNK_QUERY_RULE =
  'or junk: it repeats the title in two languages; it garbles the title, a word added inside the ' +
  'title or a word of the title replaced by another word (another grammatical form of a title word, ' +
  'such as another case or number, or a usual variant of the title in this language, is not a ' +
  'change); it has a word of another language that is ' +
  'neither a title of the book in any language, nor the name of its author, nor a word that readers ' +
  'of this language use as it is (such as "online") - a name of a character written in ' +
  'another alphabet than the query is such a word; ';

/** Стадия `seo_core_classify`: группа частоты, исключение, раздел и намерение каждого запроса. */
export function seoClassifyRequest(input: SeoClassifyInput): ShapedRequest {
  const language = `${LANGUAGE_NAMES[input.language]} (language code "${input.language}")`;
  const [book, entities, queries] = fenceAll([
    [
      'BOOK',
      [
        `title: ${input.title}`,
        `other titles: ${input.altTitles.length === 0 ? NONE : input.altTitles.join('; ')}`,
        `author: ${input.author}`,
      ].join('\n'),
    ],
    ['ENTITIES', listOrNone(input.entities.map((e) => `${e.key} (${e.type}): ${e.name}`))],
    ['QUERIES', input.queries.map(classifyLine).join('\n')],
  ]);
  const system =
    `You sort search queries in ${language} about one book for the pages of a website. For every ` +
    'query answer one item with its number n and these fields. ' +
    'tier: how often people search this query, on its own and not compared with the other ' +
    'queries of this list - "high" (a mass query about the book, searched by many readers every ' +
    'month), "mid" (a noticeable query), "low" (a rare query of the long tail). ' +
    `exclude: "${SEO_EXCLUDE_FOREIGN_WORK}" when the query is about another work with the same ` +
    'title, or about a film or series as such, without a link to the text of the book: its cast, ' +
    'actors, release date, trailer, where to watch it; a query that compares an adaptation with ' +
    'the book or asks how the film differs from the text is not excluded. ' +
    `"${SEO_EXCLUDE_OFFTOPIC}" when it is meaningless, cut off in the middle so that it is not a complete query ("the book is related to", "can one call the book"; the title alone or with a word like "about" or "ending" is complete), or not about this book, ` +
    JUNK_QUERY_RULE +
    'otherwise "". ' +
    'Queries marked [check] name neither the book, nor its author, nor its characters: check them ' +
    'for another work with particular care. ' +
    (input.queries.some((q) => q.page) ? GSC_HINT_RULE : '') +
    'target: the page of the site the query belongs to - "main_description" (the book page: the ' +
    'book as a whole, its reviews, its adaptations compared with the text), "main_faq" (a question about the ' +
    'book), "summary" (plot, summary, chapters), "analysis" (themes, meaning, symbols, quotes, ' +
    'essays), "world" (the list of characters as a whole, no single character), "world_entity" ' +
    '(one character, place, object or term of the book). ' +
    'entity: for "world_entity" - the key from the ENTITIES block, or "" when the one character ' +
    'or named thing has no key there; "" for every other target. ' +
    // Хвост живой проверки F09-3: модель привязывала второстепенного героя без своей сущности
    // к главному (тётя Марлоу, невеста Курца); "" код кладёт в world с «нет страницы».
    MINOR_CHARACTER_RULE +
    KEYLESS_THING_RULE +
    'intent: "read", "plot", "meaning", "character", "quote", "question" or "find" (find the ' +
    'book itself). ' +
    'Answer every number of the list exactly once. ' +
    FENCE_RULE;
  return shapedRequest('seo_core_classify', SEO_CLASSIFY_SHAPE, [
    { role: 'system', content: system },
    {
      role: 'user',
      content:
        `The book is in the ${book.name} block, the keys of its world in the ${entities.name} ` +
        `block and the numbered queries in the ${queries.name} block.\n${book.block}\n\n` +
        `${entities.block}\n\n${queries.block}`,
    },
  ]);
}
