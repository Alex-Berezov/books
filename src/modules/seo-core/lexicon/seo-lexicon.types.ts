import type { SeoIntent } from '@prisma/client';

/**
 * Шаблон затравки (F09-1, `product.md` §3 п.1): `{t}` — название версии, `{a}` — автор,
 * `{n}` — имя сущности мира. Шаблон с `{n}` разворачивается по каждой сущности; намерение —
 * то, которое правила `seo-distribute.ts` обязаны дать развёрнутой фразе (посадка словаря).
 */
export interface SeoSeedTemplate {
  pattern: string;
  intent: Exclude<SeoIntent, 'offtopic'>;
}

/**
 * Словарь языка: шаблоны затравки и маркеры правил `product.md` §4. Маркер — слова через пробел
 * в виде `normalizeSeoPhrase`; слово с `*` на конце — начало слова (`характеристик*` ловит
 * «характеристика», «характеристику»). Маркер ищется целыми словами подряд.
 */
export interface SeoLexicon {
  seeds: readonly SeoSeedTemplate[];
  /** Правило 1: пиратские запросы — в `excluded` всегда (U4). */
  piracy: readonly string[];
  /** Правило 2: «характеристика / образ / кто такой» рядом с именем сущности. */
  character: readonly string[];
  /** Правило 3: «герои / персонажи» без имени — общая страница мира. */
  worldList: readonly string[];
  /**
   * Правило 3: разбор героя («character analysis») — без сущности мира строка идёт в `World`, а не
   * в `Analysis` по слову «analysis» внутри маркера (`F09-9`).
   */
  characterStudy: readonly string[];
  /** Правило 4: пересказ. */
  summary: readonly string[];
  /** Правило 5: разбор. Цитаты — подмножество с намерением `quote`. */
  analysis: readonly string[];
  /**
   * Подмножество `analysis`, которое называет жанр страницы («анализ», «essay»), а не тему: в тексте
   * разбора его нет, поэтому покрытие ключа его не требует (`seo-coverage.ts`). Слова темы («символ»,
   * «themes») — требует (решение `F09 | F09-5 круг 6 PM`). Раскладка ядра поле не читает.
   */
  analysisIntent: readonly string[];
  quote: readonly string[];
  /** Правило 6: вопрос. */
  question: readonly string[];
  /** Вопросительные слова: фраза с них не идёт в мету и описание по «книга» и «отзывы» (`F09-9`). */
  questionStart: readonly string[];
  /** Подмножество `questionStart`: «где читать <название> онлайн» — правило 7, а не вопрос. */
  whereStart: readonly string[];
  /** Правило 7: «читать онлайн» (только при читалке, иначе `no_reader`), «книга», «о чём», «отзывы». */
  readOnline: readonly string[];
  book: readonly string[];
  about: readonly string[];
  reviews: readonly string[];
  /**
   * Служебные слова языка (артикли, союзы, предлоги): слово названия из них книгу не называет — фраза
   * «анна и король» у «Войны и мира» уходит модели с пометкой «проверить на чужое произведение»
   * (`F09-3`, шаг 3). Слова короче трёх букв служебными считаются и без списка.
   */
  functionWords: readonly string[];
}
