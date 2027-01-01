import { Language } from '@prisma/client';
import { StoredBookAnalysis } from '../../book-analysis/book-analysis-data';
import { computeAnalysisCore } from '../../book-analysis/book-analysis-core';
import {
  relationError,
  relationTargetKeys,
  speakerError,
} from '../../book-analysis/book-analysis-refs';
import {
  BOOK_ANALYSIS_LIMITS,
  BookAnalysisQuoteDto,
} from '../../book-analysis/dto/book-analysis-blocks.dto';
import type { UpdateBookAnalysisDto } from '../../book-analysis/dto/update-book-analysis.dto';
import { NameEntry } from '../check/mechanical-check';
import type { SeoCoverage } from '../../seo-core/seo-coverage';
import { isQuoteSeoPhrase, SeoNameOnlyContext } from '../../seo-core/seo-distribute';
import { normalizeSeoPhrase } from '../../seo-core/seo-normalize';
import { analysisImportErrors, quoteCheck } from './analysis-import';
import {
  ChapterIndex,
  foldedParagraphs,
  foldTitle,
  quotedInText,
} from '../draft-quality/quote-check';
import {
  checkJunk,
  checkLanguage,
  checkNames,
  checkQuotes,
  codeRemark,
  DraftRemark,
} from '../draft-quality/text-checks';
import {
  AnalysisTarget,
  blocksValue,
  DroppedQuote,
  errorPath,
  pathInTarget,
  StepBlocks,
  STEP_TARGETS,
  StepDraft,
  StepFix,
  LIST_VALUE_TARGETS,
} from './analysis-write.data';
import { EXTERNAL_STEP, READER_STEP } from './analysis-write.constants';

/**
 * Код-проверки хода анализа (`features/F07-analysis-autofill/tech.md` §3, `product.md` §3.2;
 * решение арбитра `F07 | F07-1`, В3). Две группы:
 *
 * - **правки без переделки** (`fixDraft`): цитата не дословно в своей главе - выброшена, хранится
 *   фрагмент главы (`QUOTE_NOT_VERBATIM`, Р20 `F05-11`); номер главы не из версии - снят
 *   (`CHAPTER_UNKNOWN`); элементов больше предела импорта - хвост отрезан (`LIMIT_OUT`); связь героя
 *   на эпизодического, неизвестного или на себя и неизвестный `speakerKey` цитаты сняты по одной
 *   (`IMPORT_INVALID`, `T246`) - иначе импорт снял бы весь блок; повтор ключа героя снят (`T251`);
 * - **замечания, которые зовут переделку** (`stepRemarks`): ответ не проходит DTO импорта или
 *   ссылки на слитом объекте (`IMPORT_INVALID`, путь поля), язык, имена и мусор - функции `F06-1`;
 *   два разных героя под одним ключом (`CONTRADICTION`).
 *
 * `CORE_MISSING` - флаг шага 3 без переделки (`coreRemark`): анализ всё равно пишется.
 */

type Quoted = BookAnalysisQuoteDto;

/**
 * Цитата по главе: нашлась - фрагмент главы с номером; нет - `null` и строка в `dropped`.
 * Номер главы не из версии - тоже выброс (`CHAPTER_MISSING`): цитата без главы не сверяется (Р6).
 */
function verifyQuote(
  path: string,
  quote: Quoted,
  chapters: ChapterIndex,
  dropped: StepDraft['droppedQuotes'],
): Quoted | null {
  const chapter = quote.chapter ?? 0;
  const found = quoteCheck(quote.text, chapter, chapters);
  if ('text' in found) return { text: found.text, chapter };
  dropped.push({
    path,
    text: quote.text,
    chapter: chapter > 0 ? chapter : null,
    reason: found.reason,
  });
  return null;
}

/** Хвост списка сверх предела импорта - отрезан с причиной (`LIMIT_OUT`). */
function limited<T>(list: T[], max: number, path: string, fixes: StepFix[]): T[] {
  if (list.length <= max) return list;
  fixes.push({
    code: 'LIMIT_OUT',
    path,
    note: `${list.length - max} of ${list.length} cut: the import takes at most ${max}`,
  });
  return list.slice(0, max);
}

/** Номера глав не из версии сняты с элемента (`CHAPTER_UNKNOWN`); пусто - поля нет. */
function knownChapters(
  list: number[] | null | undefined,
  chapters: ChapterIndex,
  path: string,
  fixes: StepFix[],
): number[] | undefined {
  if (!list || list.length === 0) return undefined;
  const known = list.filter((n) => chapters.has(n));
  const unknown = list.filter((n) => !chapters.has(n));
  if (unknown.length > 0) {
    fixes.push({
      code: 'CHAPTER_UNKNOWN',
      path,
      note: `chapters ${unknown.join(', ')} are not in this version: removed`,
    });
  }
  const unique = [...new Set(known)];
  return unique.length > 0 ? unique : undefined;
}

/** Путь правки «один ключ у двух разных героев» - по нему `sharedKeyRemarks` зовёт переделку. */
const SHARED_KEY_PATH = /^characters\.\d+\.key$/;

/**
 * Элементы блока без повторов ключа: остаётся первый (`IMPORT_INVALID` правкой кода; герои - `T251`,
 * темы - `T256`): импорт отбил бы повтором весь блок (`duplicate key`). Повтор того же элемента -
 * путь элемента; другой элемент под тем же ключом (имя `label` не совпало) - путь ключа (у героев
 * его ловит `SHARED_KEY_PATH`). Ключа или имени в ответе может не быть (читатели шагов убирают
 * пустые поля): элементы без ключа судит импорт.
 */
function uniqueByKey<T extends { key?: string }>(
  items: readonly T[],
  block: 'characters' | 'themes',
  label: (item: T) => string | undefined,
  fixes: StepFix[],
): T[] {
  const first = new Map<string, T>();
  return items.filter((item, i) => {
    if (!item.key) return true;
    const kept = first.get(item.key);
    if (!kept) {
      first.set(item.key, item);
      return true;
    }
    const [keptName, name] = [label(kept) ?? '', label(item) ?? ''];
    fixes.push({
      code: 'IMPORT_INVALID',
      path: foldTitle(keptName) === foldTitle(name) ? `${block}.${i}` : `${block}.${i}.key`,
      note: `duplicate key "${item.key}": "${keptName}" is kept, "${name}" is dropped`,
    });
    return false;
  });
}

/**
 * Два разных героя под одним ключом: второго снял `fixDraft`, вернёт его только переделка (решение
 * арбитра `T251 | qa-круг-1`). Код не `IMPORT_INVALID`: тот снял бы весь блок героев, останься
 * повтор и после переделки.
 */
const sharedKeyRemarks = (fixes: readonly StepFix[]): DraftRemark[] =>
  fixes
    .filter((fix) => SHARED_KEY_PATH.test(fix.path))
    .map((fix) =>
      codeRemark(
        'CONTRADICTION',
        fix.path,
        `Two different characters share one key: ${fix.note}. Give both, each with a key of its own.`,
      ),
    );

/** Цитата без говорящего, которого нет среди героев (`IMPORT_INVALID` правкой кода): сама остаётся. */
function withKnownSpeaker<T extends { speakerKey?: string | null }>(
  quote: T,
  index: number,
  speakers: ReadonlySet<string>,
  fixes: StepFix[],
): T {
  const why = speakerError(quote.speakerKey, speakers);
  if (!why) return quote;
  fixes.push({
    code: 'IMPORT_INVALID',
    path: `keyQuotes.${index}.speakerKey`,
    note: `${why}: the speaker is dropped, the quote is kept`,
  });
  const next = { ...quote };
  delete next.speakerKey;
  return next;
}

/**
 * Цитаты анализа, предложения или итога хода после замены героев (`T251`); снимать нечего - `null`.
 */
export function withoutOrphanSpeakers<T extends { speakerKey?: string | null }>(
  quotes: readonly T[],
  cast: readonly { key: string }[],
  fixes: StepFix[],
): T[] | null {
  const speakers = new Set(cast.map((c) => c.key));
  const out = quotes.map((quote, i) => withKnownSpeaker(quote, i, speakers, fixes));
  return out.some((quote, i) => quote !== quotes[i]) ? out : null;
}

/**
 * Правки кода до проверок (В3): цитаты всех мест анализа - через `quoteCheck`, главы - по главам
 * версии, пределы - по `BOOK_ANALYSIS_LIMITS`. Сначала сверка цитат, потом предел (Р19 `F05-11`):
 * выброшенная цитата места в пределе не занимает. Ссылки на героев - после предела того, на кого
 * ссылаются, и до предела связей (`T246`). Пустой после правок список - блока нет (Л4). `cast` -
 * герои, которыми запишется анализ, если блока героев в ответе нет (`LinkTargets.writtenCast`).
 */
export function fixDraft(
  blocks: StepBlocks,
  chapters: ChapterIndex,
  cast: readonly { key: string }[],
): Pick<StepDraft, 'blocks' | 'droppedQuotes' | 'fixes'> {
  const droppedQuotes: StepDraft['droppedQuotes'] = [];
  const fixes: StepFix[] = [];
  const LIMITS = BOOK_ANALYSIS_LIMITS;
  const out: StepBlocks = { ...blocks };

  if (blocks.characters) {
    // Сначала предел героев, потом ссылки на них, потом предел связей (решение арбитра
    // `T246 | qa-круг-4`): связь на отрезанного героя выброшена, хорошие связи не режет предел.
    // Повтор ключа снимается до предела: импорт отбил бы им весь блок (`duplicate key`, `T251`).
    const unique = uniqueByKey(blocks.characters, 'characters', (c) => c.name, fixes);
    const kept = limited(unique, LIMITS.characters, 'characters', fixes);
    const keys = new Set(kept.map((c) => c.key));
    const cut = new Set(unique.slice(LIMITS.characters).map((c) => c.key));
    const targets = relationTargetKeys(kept);
    const characters = kept.map((c) => {
      const next = { ...c };
      if (c.quote) {
        const quote = verifyQuote(`characters.${c.key}.quote`, c.quote, chapters, droppedQuotes);
        if (quote) next.quote = quote;
        else delete next.quote;
      }
      if (c.relations) {
        const relations = c.relations.filter((r, j) => {
          const why = cut.has(r.to)
            ? `"${r.to}" is cut by the import limit of characters`
            : relationError(c.key, r.to, keys, targets);
          if (why) {
            fixes.push({
              code: 'IMPORT_INVALID',
              path: `characters.${c.key}.relations.${j}.to`,
              note: `${why}: the relation is dropped`,
            });
          }
          return why === null;
        });
        if (relations.length > 0) {
          next.relations = limited(
            relations,
            LIMITS.relations,
            `characters.${c.key}.relations`,
            fixes,
          );
        } else delete next.relations;
      }
      if (c.themeKeys) {
        next.themeKeys = limited(
          c.themeKeys,
          LIMITS.themeKeys,
          `characters.${c.key}.themeKeys`,
          fixes,
        );
      }
      return next;
    });
    out.characters = characters;
  }

  if (blocks.keyQuotes) {
    // Говорящие - герои, которыми запишется анализ: непустой блок героев ответа после предела, иначе
    // `cast` - тот же состав, с которым сверяет `importRemarks`: пустой блок героев снимает Л4 ниже,
    // и импорт берёт героев прошлых шагов (решения арбитра `T246 | qa-круг-4`, `qa-круг-6`).
    // Неизвестный говорящий снят, цитата остаётся: иначе `IMPORT_INVALID` снимал весь блок цитат.
    const speakers = new Set((out.characters?.length ? out.characters : cast).map((c) => c.key));
    const verified = blocks.keyQuotes.flatMap((q, i) => {
      const quote = verifyQuote(`keyQuotes.${i}`, q, chapters, droppedQuotes);
      return quote ? [{ i, quote: { ...q, ...quote } }] : [];
    });
    // Говорящий сверяется после предела цитат: правка не говорит о цитате, которую срежет предел.
    // Путь говорящего - по месту цитаты в блоке, который запишется (`T256`): выброшенная выше
    // цитата сдвигает номера, и сырой номер указал бы на соседнюю.
    const kept = limited(verified, LIMITS.keyQuotes, 'keyQuotes', fixes);
    out.keyQuotes = kept.map(({ quote }, k) => withKnownSpeaker(quote, k, speakers, fixes));
  }

  if (blocks.style) {
    const style = blocks.style.map((s, i) => {
      const next = { ...s };
      if (s.example) {
        const example = verifyQuote(`style.${i}.example`, s.example, chapters, droppedQuotes);
        if (example) next.example = example;
        else delete next.example;
      }
      return next;
    });
    out.style = limited(style, LIMITS.style, 'style', fixes);
  }

  if (blocks.themes) {
    // Повтор ключа темы снимается до правок и предела, как у героев (`T256`).
    const unique = uniqueByKey(blocks.themes, 'themes', (theme) => theme.title, fixes);
    const themes = unique.map((theme) => {
      const next = { ...theme };
      const known = knownChapters(theme.chapters, chapters, `themes.${theme.key}.chapters`, fixes);
      if (known)
        next.chapters = limited(known, LIMITS.chapters, `themes.${theme.key}.chapters`, fixes);
      else delete next.chapters;
      if (theme.quotes) {
        const quotes = theme.quotes.flatMap((q, j) => {
          const quote = verifyQuote(`themes.${theme.key}.quotes.${j}`, q, chapters, droppedQuotes);
          return quote ? [{ ...q, ...quote }] : [];
        });
        const kept = limited(quotes, LIMITS.themeQuotes, `themes.${theme.key}.quotes`, fixes);
        if (kept.length > 0) next.quotes = kept;
        else delete next.quotes;
      }
      return next;
    });
    out.themes = limited(themes, LIMITS.themes, 'themes', fixes);
  }

  if (blocks.symbols) {
    const symbols = blocks.symbols.map((s, i) => {
      const next = { ...s };
      const known = knownChapters(s.chapters, chapters, `symbols.${i}.chapters`, fixes);
      if (known) next.chapters = limited(known, LIMITS.chapters, `symbols.${i}.chapters`, fixes);
      else delete next.chapters;
      if (s.quote) {
        const quote = verifyQuote(`symbols.${i}.quote`, s.quote, chapters, droppedQuotes);
        if (quote) next.quote = quote;
        else delete next.quote;
      }
      return next;
    });
    out.symbols = limited(symbols, LIMITS.symbols, 'symbols', fixes);
  }

  // Шаги 4-5: пределы импорта; пределы `timeline` и `adaptations` режет разбор ответа вместе со
  // ссылками на источники (`readExternal`).
  if (blocks.misreadings) {
    out.misreadings = limited(blocks.misreadings, LIMITS.misreadings, 'misreadings', fixes);
  }
  if (blocks.discussionQuestions) {
    out.discussionQuestions = limited(
      blocks.discussionQuestions,
      LIMITS.discussionQuestions,
      'discussionQuestions',
      fixes,
    );
  }
  if (blocks.faq) out.faq = limited(blocks.faq, LIMITS.faq, 'faq', fixes);
  if (blocks.sources) out.sources = limited(blocks.sources, LIMITS.sources, 'sources', fixes);

  for (const key of LIST_VALUE_TARGETS) {
    if (out[key]?.length === 0) delete out[key];
  }
  return { blocks: out, droppedQuotes, fixes };
}

/** Тело импорта: итоги прошлых шагов, поверх - ответ шага; `facts` - поверх сохранённых подполей. */
function importBody(
  language: Language,
  stored: StoredBookAnalysis,
  merged: StepBlocks,
  blocks: StepBlocks,
): UpdateBookAnalysisDto {
  const body: StepBlocks = { ...merged, ...blocks };
  if (merged.facts || blocks.facts) {
    body.facts = { ...(stored.facts ?? {}), ...(merged.facts ?? {}), ...(blocks.facts ?? {}) };
  }
  return { language, ...body } as UpdateBookAnalysisDto;
}

/** Блок, к которому относится путь поля (`characters.0.name` → `characters`). */
export const blockOfPath = (path: string): string => path.split(/[.[:]/, 1)[0];

/**
 * `IMPORT_INVALID` (`tech.md` §3): DTO импорта и `checkAnalysisRefs` на **слитом** объекте -
 * ответ шага поверх итогов прошлых шагов поверх сохранённого анализа. В замечании - путь поля.
 * Только поля блоков этого шага: ошибки чужих блоков шаг не исправит.
 */
export function importRemarks(
  language: Language,
  stored: StoredBookAnalysis,
  merged: StepBlocks,
  blocks: StepBlocks,
): DraftRemark[] {
  const own = new Set(Object.keys(blocks));
  return analysisImportErrors(stored, importBody(language, stored, merged, blocks))
    .filter((error) => own.has(blockOfPath(error)))
    .map((error) => {
      const path = errorPath(error);
      return codeRemark(
        'IMPORT_INVALID',
        path,
        `The field ${error}. Fix this field or leave the element out.`,
      );
    });
}

/** Текстовое поле шага: путь, текст и длинный ли он (толкование, а не имя или подпись). */
interface TextField {
  path: string;
  text: string;
  long: boolean;
}

/** Текстовые поля блоков шага; цитаты не входят - их текст дословно из книги. */
function textFields(blocks: StepBlocks): TextField[] {
  const fields: TextField[] = [];
  const add = (path: string, text: string | null | undefined, long: boolean) => {
    if (typeof text === 'string' && text.trim() !== '') fields.push({ path, text, long });
  };
  for (const [key, value] of Object.entries(blocks.facts ?? {})) {
    add(`facts.${key}`, value as string | null, false);
  }
  add('mainIdea', blocks.mainIdea, true);
  add('titleMeaning', blocks.titleMeaning, true);
  add('endingMeaning', blocks.endingMeaning, true);
  add('context', blocks.context, true);
  add('reception', blocks.reception, true);
  (blocks.misreadings ?? []).forEach((m, i) => {
    add(`misreadings.${i}.myth`, m.myth, false);
    add(`misreadings.${i}.explanation`, m.explanation, true);
  });
  (blocks.discussionQuestions ?? []).forEach((q, i) => add(`discussionQuestions.${i}`, q, false));
  (blocks.faq ?? []).forEach((f, i) => {
    add(`faq.${i}.question`, f.question, false);
    add(`faq.${i}.answer`, f.answer, true);
  });
  (blocks.timeline ?? []).forEach((t, i) => add(`timeline.${i}.event`, t.event, false));
  (blocks.adaptations ?? []).forEach((a, i) => {
    add(`adaptations.${i}.title`, a.title, false);
    add(`adaptations.${i}.differences`, a.differences, true);
  });
  (blocks.sources ?? []).forEach((src, i) => add(`sources.${i}.title`, src.title, false));
  (blocks.characters ?? []).forEach((c) => {
    add(`characters.${c.key}.name`, c.name, false);
    add(`characters.${c.key}.description`, c.description, true);
    add(`characters.${c.key}.arc.from`, c.arc?.from, false);
    add(`characters.${c.key}.arc.to`, c.arc?.to, false);
    (c.relations ?? []).forEach((r, j) =>
      add(`characters.${c.key}.relations.${j}.label`, r.label, false),
    );
  });
  (blocks.keyQuotes ?? []).forEach((q, i) =>
    add(`keyQuotes.${i}.interpretation`, q.interpretation, true),
  );
  (blocks.style ?? []).forEach((s, i) => {
    add(`style.${i}.device`, s.device, false);
    add(`style.${i}.explanation`, s.explanation, true);
  });
  (blocks.themes ?? []).forEach((theme) => {
    add(`themes.${theme.key}.title`, theme.title, false);
    add(`themes.${theme.key}.interpretation`, theme.interpretation, true);
    (theme.quotes ?? []).forEach((q, j) =>
      add(`themes.${theme.key}.quotes.${j}.comment`, q.comment, false),
    );
  });
  (blocks.symbols ?? []).forEach((s, i) => {
    add(`symbols.${i}.title`, s.title, false);
    add(`symbols.${i}.interpretation`, s.interpretation, true);
  });
  return fields;
}

const WHERE_PATH_MAX = 80;

/** Место замечания - путь поля впереди: так флаг находит свой блок (`remarksOfTarget`). */
const atPath = (path: string, remark: DraftRemark): DraftRemark => {
  const where = `${path}: ${remark.where}`;
  return {
    ...remark,
    where: where.length > WHERE_PATH_MAX ? `${where.slice(0, WHERE_PATH_MAX - 1)}…` : where,
  };
};

/**
 * `LANGUAGE_MIXED`, `NAME_MISMATCH`, `JUNK` (`F06-1`) по текстовым полям шага. Служебные фразы
 * и Markdown - у всех полей; обрыв на полуслове - только у длинных: имя, подпись и строка
 * карточки - фраза, а не законченное предложение (решение арбитра `F07 | F07-1a`, Р10).
 */
export function textRemarks(
  blocks: StepBlocks,
  language: Language,
  glossary: readonly NameEntry[],
): DraftRemark[] {
  return textFields(blocks).flatMap((f) =>
    [
      ...checkJunk(f.text, { subheadings: false, breakOff: f.long }),
      ...checkLanguage(f.text, language, glossary),
      ...checkNames(f.text, language, glossary),
    ].map((r) => atPath(f.path, r)),
  );
}

/**
 * Цитата в кавычках внутри толкования - от стольких слов (`F07-5`, решение арбитра `F07 | F07-5`):
 * ниже порога пересказа - на живом прогоне выдуманы «hará algo», «alumbra sin ver», «como una
 * oración»; одно слово в кавычках - термин или ирония, а не цитата.
 */
export const INNER_QUOTE_MIN_WORDS = 2;

/**
 * Цели шагов, чьи кавычки с книгой не сверяются: внешний шаг пишет по источникам, шаг для
 * читателя - по кратким содержаниям глав, текста книги его автор не видит (решение арбитра
 * `F07 | F07-5`, круг 3 `/qa`). Исключение - по полному пути цели, а не по блоку: `facts.genre`
 * шага 5 не снимает `facts.narrator` шага 1.
 */
const NOT_BOOK_TARGETS: readonly AnalysisTarget[] = [
  ...STEP_TARGETS[READER_STEP],
  ...STEP_TARGETS[EXTERNAL_STEP],
];

/**
 * Поле сверяется с книгой: длинное поле `textFields` (толкование, описание, пояснение) шагов 1-3.
 * Приём, подпись связи, дуга героя, имя и заголовок - нет: кавычки там - термин или ярлык.
 */
const quotesTheBook = (f: TextField): boolean =>
  f.long && !NOT_BOOK_TARGETS.some((target) => pathInTarget(f.path, target));

/**
 * `QUOTE_NOT_VERBATIM` по цитатам в кавычках внутри текстов толкований (`F07-5`, решения арбитра
 * `F07 | F07-5`): не нашлась ни в одном абзаце версии (`quotedInText`) - замечание с переделкой
 * и флаг на месте; текст не режется и не выбрасывается (U5). Название книги (любой её версии,
 * в том числе оригинальное) или главы в кавычках - не цитата: точное совпадение без знаков по
 * краям (`foldTitle`, `T182`). Поля `quote`/`text`/`example` сверяет `fixDraft`. Книга
 * сворачивается для сверки только когда есть что сверять, `foldedBook` отдаёт свёртку, общую
 * на все попытки шага (`bookFolder`). Нет глав (оценка цены) - замечаний нет.
 */
export function innerQuoteRemarks(
  blocks: StepBlocks,
  chapters: ChapterIndex,
  titles: readonly string[] = [],
  foldedBook: () => readonly string[] = bookFolder(chapters),
): DraftRemark[] {
  if (chapters.size === 0) return [];
  // Название из одних знаков («* * *», «—») сворачивается в пустую строку - это не название.
  const named = new Set(titles.map(foldTitle).filter((t) => t !== ''));
  const matches = (quote: string) =>
    named.has(foldTitle(quote)) || quotedInText(quote, foldedBook());
  return textFields(blocks)
    .filter(quotesTheBook)
    .flatMap((f) =>
      checkQuotes(f.text, matches, { minWords: INNER_QUOTE_MIN_WORDS }).remarks.map((r) =>
        atPath(f.path, r),
      ),
    );
}

/** Свёртка абзацев книги для `innerQuoteRemarks`: считается при первом запросе и один раз. */
export function bookFolder(chapters: ChapterIndex): () => readonly string[] {
  let folded: string[] | null = null;
  return () => (folded ??= foldedParagraphs(chapters));
}

/** Замечания кода шага, которые зовут переделку (В3). */
export function stepRemarks(input: {
  language: Language;
  stored: StoredBookAnalysis;
  merged: StepBlocks;
  draft: StepDraft;
  glossary: readonly NameEntry[];
  chapters: ChapterIndex;
  /** Название книги и главы: в кавычках - не цитата. */
  titles?: readonly string[];
  /** Свёртка книги, общая на попытки шага (`bookFolder`); нет - своя на вызов. */
  foldedBook?: () => readonly string[];
}): DraftRemark[] {
  return [
    ...importRemarks(input.language, input.stored, input.merged, input.draft.blocks),
    ...sharedKeyRemarks(input.draft.fixes),
    ...textRemarks(input.draft.blocks, input.language, input.glossary),
    ...innerQuoteRemarks(input.draft.blocks, input.chapters, input.titles, input.foldedBook),
  ];
}

/**
 * `CORE_MISSING` (`tech.md` §3; решение арбитра `F07 | F07-1a`, К5): ядро по **записанному** -
 * по сохранённому анализу, перечитанному после записи шага 3 (или после его окончательного
 * падения). Флаг без переделки; совпадает с `hasCore` записи (U6).
 */
export function coreRemark(stored: StoredBookAnalysis): DraftRemark | null {
  const core = computeAnalysisCore(stored);
  if (core.hasCore) return null;
  return codeRemark(
    'CORE_MISSING',
    'core',
    `The core is not complete: ${core.missing.map((m) => `${m.part} ${m.have} of ${m.need}`).join(', ')}.`,
  );
}

/**
 * `QUOTE_KEY_MISSING` у «Главной мысли» (`F09-12`, решение арбитра `F09 | F09-12` В2): цитатный главный
 * (`isQuoteSeoPhrase`), которого сводка покрытия страницы черновика (`noteDraftCoverage`) не нашла, -
 * после записи шага, «Accept» или «Discard» (в том числе отклонённых «Key quotes», `LEGACY-522`).
 * Флаг без переделки и без вызова модели: «найден» - та же сводка, что `primary_missing`, вторую
 * проверку покрытия не заводит; в REMARKS переделки не идёт (решение 29.12.2026 о вставках).
 */
export function quoteKeyRemark(
  coverage: SeoCoverage | null,
  names: SeoNameOnlyContext,
): DraftRemark | null {
  const lost = (coverage?.keywords ?? [])
    .filter((k) => k.primary && !k.found && isQuoteSeoPhrase(normalizeSeoPhrase(k.phrase), names))
    .map((k) => `"${k.phrase}"`);
  if (lost.length === 0) return null;
  return codeRemark(
    'QUOTE_KEY_MISSING',
    'mainIdea',
    `The main key about quotes is not on the page: ${lost.join(', ')}. Regenerate the main idea ` +
      'to place it, or accept key quotes that carry it.',
  );
}

/** Выброшенные цитаты шага с номером шага - для `droppedQuotes` хода. */
export const stepDroppedQuotes = (
  step: DroppedQuote['step'],
  dropped: StepDraft['droppedQuotes'],
): DroppedQuote[] => dropped.map((d) => ({ step, ...d }));

/**
 * Код-проверка ответа перегенерации блока (`F07-2b`): ответ без целевого блока - замечание и
 * переделка, а не пустой итог без замечаний; новые темы без ключа прежней темы, на которую
 * ссылаются записанные герои или цитаты, - замечание и переделка (решение арбитра `F07 | F07-2b`,
 * п.3). Путь замечания о теме - ссылка героя или цитаты, а не `themes`: `IMPORT_INVALID` по пути
 * блока снимает сам блок (`withoutInvalid`), и перегенерация ушла бы ни с чем вместо предложения
 * с флагом.
 */
export function regenRemarks(
  draft: StepDraft,
  target: AnalysisTarget,
  stored: StoredBookAnalysis,
): DraftRemark[] {
  if (blocksValue(draft.blocks, target) === undefined) {
    return [
      codeRemark(
        'IMPORT_INVALID',
        target,
        `The answer has no block "${target}" - the block to rewrite. Give it.`,
      ),
    ];
  }
  if (target !== 'themes') return [];
  const kept = new Set((draft.blocks.themes ?? []).map((theme) => theme.key));
  const known = new Set((stored.themes ?? []).map((theme) => theme.key));
  // Ключ темы → первая ссылка на него (герой по ключу, цитата по номеру в сохранённом блоке).
  const firstRef = new Map<string, string>();
  const note = (path: string, keys: readonly string[] | null | undefined) =>
    (keys ?? []).forEach((key) => firstRef.has(key) || firstRef.set(key, path));
  (stored.characters ?? []).forEach((hero) =>
    note(`characters.${hero.key}.themeKeys`, hero.themeKeys),
  );
  (stored.keyQuotes ?? []).forEach((quote, i) => note(`keyQuotes.${i}.themeKeys`, quote.themeKeys));
  return [...firstRef]
    .filter(([key]) => known.has(key) && !kept.has(key))
    .map(([key, path]) =>
      codeRemark(
        'IMPORT_INVALID',
        path,
        `The theme "${key}" is linked from the characters or the key quotations: keep this theme with the same key.`,
      ),
    );
}
