import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { stableJson } from '../../../shared/json/stable-json';
import { ContentDraft, Language, Prisma } from '@prisma/client';
import { lockVersionRow } from '../version-lock';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  BOOK_ANALYSIS_SELECT,
  EMPTY_BOOK_ANALYSIS,
  readStoredAnalysis,
  StoredBookAnalysis,
} from '../../book-analysis/book-analysis-data';
import { BOOK_ANALYSIS_TX_OPTIONS, lockBookAnalysis } from '../../book-analysis/book-analysis-lock';
import { BookAnalysisService } from '../../book-analysis/book-analysis.service';
import { BOOK_ANALYSIS_LIMITS } from '../../book-analysis/dto/book-analysis-blocks.dto';
import type { UpdateBookAnalysisDto } from '../../book-analysis/dto/update-book-analysis.dto';
import { compactBlock } from '../../../shared/prisma/compact-block.util';
import { llmTaskConflict } from '../../llm-worker/llm-worker.errors';
import { analysisPage } from '../../seo-core/seo-pages';
import { withSeoCoverage } from '../../seo-core/seo-coverage';
import { seoRuleContextOf } from '../../seo-core/seo-rule-context';
import { SeoUsageService } from '../../seo-core/seo-usage.service';
import { analysisImportErrors } from './analysis-import';
import {
  AcceptConfirm,
  acceptReader,
  saveNotingAutoText,
} from '../content-draft/auto-text-landing';
import { reviewedVerdict } from '../draft-quality/quality-loop';
import { codeRemark, DraftRemark } from '../draft-quality/text-checks';
import { blockOfPath, coreRemark, quoteKeyRemark, withoutOrphanSpeakers } from './analysis-checks';
import {
  ANALYSIS_BLOCK_CHANGED,
  ANALYSIS_ITEM_NOT_PROPOSED,
  ANALYSIS_PROPOSAL_CHANGED,
  ANALYSIS_REGEN_IN_PROGRESS,
  CORE_STEP,
  ANALYSIS_WRITE_REFUSED,
  SOURCES_FULL_ERROR,
} from './analysis-write.constants';
import {
  ANALYSIS_TARGETS,
  analysisDataJson,
  AnalysisItem,
  AnalysisVerdict,
  AnalysisSource,
  KeyPage,
  storedKeyPage,
  AnalysisStepNumber,
  AnalysisTarget,
  AnalysisWriteData,
  blockOfTarget,
  blockPrint,
  CAST_STEP,
  factField,
  isSpeakerPath,
  pendingCastItems,
  proposalPrint,
  readAnalysisData,
  speakerPathIndex,
  errorPath,
  StepFix,
  targetValue,
  THEMES_STEP,
  ThemeLinks,
  withItem,
  mergedLinks,
  removedKeys,
  withRegenTaken,
  withSources,
  withStepFixes,
  withCastSpeakersCleared,
  withoutTarget,
  type StepBlocks,
} from './analysis-write.data';
import { quotePrint } from './analysis-write.steps';

type Db = Prisma.TransactionClient;

/**
 * Чья запись идёт: ход `building` своей операции, перегенерация блока своей операцией у хода
 * `ready` или решение редактора по ходу `ready` (`F07-1b`). Не совпало - ход отбросили, отменили
 * или он кончился: ничего не пишется (`L-019`). Под замком строка хода берётся `FOR UPDATE`, а
 * данные пишутся условием статуса (и операции хода): отмена со страницы операций
 * (`onCancelled`) ждёт коммита записи шага и не проскакивает между проверкой и записью.
 */
export interface AnalysisGate {
  /** Статус строки, в котором пишутся данные; `building` - ещё и операция хода. */
  status: 'building' | 'ready';
  operationId: string | null;
  allows: (row: ContentDraft, data: AnalysisWriteData) => boolean;
}

export const analysisRunGate = (operationId: string): AnalysisGate => ({
  status: 'building',
  operationId,
  allows: (row) => row.status === 'building' && row.operationId === operationId,
});

/** Перегенерация блока `index` операцией `operationId`: пока отметка на блоке её. */
export const analysisRegenGate = (operationId: string, index: number): AnalysisGate => ({
  status: 'ready',
  operationId,
  allows: (row, data) =>
    row.status === 'ready' && data.items[index]?.regen?.operationId === operationId,
});

/** Решения редактора по блокам хода `ready` (`tech.md` §5). */
export const analysisReadyGate: AnalysisGate = {
  status: 'ready',
  operationId: null,
  allows: (row) => row.status === 'ready',
};

const notProposed = () =>
  llmTaskConflict(ANALYSIS_ITEM_NOT_PROPOSED, 'The block is not a proposal');
const proposalChanged = () =>
  llmTaskConflict(ANALYSIS_PROPOSAL_CHANGED, 'The proposal changed: read it again');
const regenInProgress = () =>
  llmTaskConflict(ANALYSIS_REGEN_IN_PROGRESS, 'This block is being regenerated');

function blockChanged(
  current: unknown,
  message = 'The block was changed after the proposal: reload it',
) {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: ANALYSIS_BLOCK_CHANGED,
    message,
    current: current ?? null,
  });
}

/**
 * Источники блока шага 5 из перегенерации (решение арбитра `F07 | F07-2b`, круг 3, B): что они
 * добавляют к сохранённым по адресу и влезает ли объединение в предел импорта. Проверка по факту -
 * по блокам, прочитанным под замком записи; объединение только добавляет, правки редактора в
 * `sources` не затираются, отпечаток для сохранности не нужен.
 */
function sourcesOf(
  item: AnalysisItem,
  stored: StoredBookAnalysis,
): { adds: boolean; fits: boolean; merged: AnalysisSource[] } {
  const merged = withSources(stored.sources, item.pendingSources ?? []);
  return {
    adds: merged.length > (stored.sources ?? []).length,
    fits: merged.length <= BOOK_ANALYSIS_LIMITS.sources,
    merged,
  };
}

/** «Accept» блока шага 5, источники которого не влезают в сохранённые: 409, тело не пишется. */
function sourcesFull() {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: ANALYSIS_WRITE_REFUSED,
    message: `The list of sources is full (at most ${BOOK_ANALYSIS_LIMITS.sources}): free some room or regenerate the block`,
    errors: [SOURCES_FULL_ERROR],
  });
}

/**
 * Связи тем, по которым ход вливает ключи в героев и цитаты: у тем из перегенерации - связи хода,
 * слитые со связями ответа (`mergedLinks`, как в `withRegenTaken`), у прочих - связи хода. Одно
 * правило у записи хода, у «Accept» и у предложений связей после них.
 */
function linksOfItem(data: AnalysisWriteData, item: AnalysisItem): ThemeLinks | null {
  return item.pendingLinks ? mergedLinks(data.themeLinks, item.pendingLinks) : data.themeLinks;
}

/** Строка хода больше не принимает запись этой операции: транзакция откатывается. */
class AnalysisRunGone extends Error {
  constructor() {
    super('The analysis run no longer takes this write');
    this.name = 'AnalysisRunGone';
  }
}

/** Итог правки данных хода: `written: false` - `fn` отказался писать (`null`). */
interface MutateResult {
  data: AnalysisWriteData;
  written: boolean;
}

/**
 * Отказ проверки ссылок на итоговой записи (решение арбитра `F07 | F07-1a`, К4): блоки первого
 * сегмента путей ошибок уходят предложением с `IMPORT_INVALID` и путём, остальные пишутся
 * повторной записью.
 */
interface Refusal {
  blocks: ReadonlySet<string>;
  errors: readonly string[];
}

/** Блоки версии под замком: решение «записать или предложить» читает их, а не копию. */
interface BlockState {
  stored: StoredBookAnalysis;
  published: boolean;
}

/** Решение по ждущим блокам шага: что пишется одной записью импорта, что - предложением. */
interface StepPlan {
  dto: UpdateBookAnalysisDto | null;
  /** Индекс элемента → содержимое (у `themeKeys` шага 3 - собранное здесь). */
  values: Map<number, unknown>;
  writes: number[];
  proposals: number[];
  /** Связям тем некуда влиться (героев или цитат нет, совпадений нет): элемент снимается. */
  empty: number[];
  /** Предложения из-за отказа проверки ссылок (К4): индекс → ошибки. */
  refused: Map<number, string[]>;
  /** `themeKeys` сверх предела импорта после слияния - отрезаны (`LIMIT_OUT`). */
  cut: StepFix[];
  /** Говорящие сохранённых цитат, снятые вместе с заменой героев, - правки шага героев (`T251`). */
  orphans: StepFix[];
  /**
   * Свои блоки, записанные вместе с решённым: герои и цитаты со связями новых тем (`F07-2b`), цитаты
   * без говорящих, которых убрали новые герои (`T251`).
   */
  linked: LinkBlock[];
}

/**
 * Ход вправе писать блок (`tech.md` §5): право на старте, версия не опубликована, и блок с
 * последней записи хода никто не менял - его отпечаток совпадает с `written`.
 */
export function writable(
  data: AnalysisWriteData,
  target: AnalysisTarget,
  state: BlockState,
): boolean {
  return (
    data.owns[target] === true &&
    !state.published &&
    data.written[target] === blockPrint(targetValue(state.stored, target))
  );
}

/** Пустое множество ключей тем: снимать нечего. */
const NO_KEYS: ReadonlySet<string> = new Set();

/** Пустые связи тем: снять ключи (`drop`) можно и там, где связей хода нет. */
const NO_LINKS: ThemeLinks = { characters: {}, keyQuotes: {} };

/**
 * `themeKeys` шага 3 поверх сохранённого блока (`characters` по ключу, `keyQuotes` по отпечатку
 * текста): только ключи записанных тем, без повторов, в предел импорта - лишнее отрезано
 * (`LIMIT_OUT`). Ключи `drop` (темы, которые убирает ждущее предложение тем) снимаются и с самого
 * элемента (решение арбитра `T237 | LEGACY-514`). Ничего не изменилось - `null`.
 */
function linkThemes<T extends { themeKeys?: string[] | null }>(
  base: readonly T[],
  idOf: (element: T) => string,
  links: Record<string, string[]>,
  themeKeys: ReadonlySet<string>,
  block: string,
  cut: StepFix[],
  drop: ReadonlySet<string>,
): T[] | null {
  const max = BOOK_ANALYSIS_LIMITS.themeKeys;
  let changed = false;
  const out = base.map((element) => {
    const id = idOf(element);
    const keys = (links[id] ?? []).filter((key) => themeKeys.has(key) && !drop.has(key));
    const own = (element.themeKeys ?? []).filter((key) => !drop.has(key));
    if (keys.length === 0 && own.length === (element.themeKeys ?? []).length) return element;
    const merged = [...new Set([...own, ...keys])];
    if (merged.length > max) {
      cut.push({
        code: 'LIMIT_OUT',
        path: `${block}.${id}.themeKeys`,
        note: `${merged.length - max} of ${merged.length} cut: the import takes at most ${max}`,
      });
    }
    const next = merged.slice(0, max);
    if (stableJson(next) === stableJson(element.themeKeys ?? [])) return element;
    changed = true;
    return { ...element, themeKeys: next };
  });
  return changed ? out : null;
}

/** Блоки, в которые вливаются связи тем шага 3 (`themeKeys`). */
const LINK_BLOCKS = ['characters', 'keyQuotes'] as const;
type LinkBlock = (typeof LINK_BLOCKS)[number];

const isLinkBlock = (target: string): target is LinkBlock =>
  (LINK_BLOCKS as readonly string[]).includes(target);

/**
 * Список героев или цитат со связями тем - одна развилка ключа связи: герой - по `key`, цитата - по
 * отпечатку текста. Ничего не добавилось - `null`.
 */
function linkBlock(
  block: LinkBlock,
  list: readonly unknown[],
  links: ThemeLinks,
  themeKeys: ReadonlySet<string>,
  cut: StepFix[],
  drop: ReadonlySet<string>,
): unknown[] | null {
  return block === 'characters'
    ? linkThemes(
        list as Array<{ key: string; themeKeys?: string[] | null }>,
        (c) => c.key,
        links.characters,
        themeKeys,
        block,
        cut,
        drop,
      )
    : linkThemes(
        list as Array<{ text: string; themeKeys?: string[] | null }>,
        (q) => quotePrint(q.text),
        links.keyQuotes,
        themeKeys,
        block,
        cut,
        drop,
      );
}

/** Сохранённый блок героев или цитат со связями тем; ничего не добавилось - `null`. */
const relinked = (
  block: LinkBlock,
  stored: StoredBookAnalysis,
  links: ThemeLinks,
  themeKeys: ReadonlySet<string>,
  cut: StepFix[],
  drop: ReadonlySet<string> = NO_KEYS,
): unknown[] | null => linkBlock(block, stored[block] ?? [], links, themeKeys, cut, drop);

/**
 * Герои или цитаты шагов 1-2 с `themeKeys` из связей тем шага 3 хода по ключу героя и отпечатку
 * цитаты (`tech.md` §2; решение арбитра `F07 | F07-1a`, А3): только ключи тем, которые есть в
 * анализе (`themeKeys`), без повторов, в предел импорта. Связей нет - значение как есть.
 */
export function withThemeLinks(
  target: AnalysisTarget,
  value: unknown,
  links: ThemeLinks | null,
  themeKeys: ReadonlySet<string>,
  cut: StepFix[],
  drop: ReadonlySet<string> = NO_KEYS,
): unknown {
  if ((!links && drop.size === 0) || !Array.isArray(value) || !isLinkBlock(target)) return value;
  return linkBlock(target, value, links ?? NO_LINKS, themeKeys, cut, drop) ?? value;
}

/** Связи тем, которые уже лежат в анализе, - по ключу героя и отпечатку цитаты (`T196`). */
const storedLinks = (stored: StoredBookAnalysis): ThemeLinks => ({
  characters: Object.fromEntries((stored.characters ?? []).map((c) => [c.key, c.themeKeys ?? []])),
  keyQuotes: Object.fromEntries(
    (stored.keyQuotes ?? []).map((q) => [quotePrint(q.text), q.themeKeys ?? []]),
  ),
});

const themeKeysOf = (themes: unknown): Set<string> =>
  new Set(((themes ?? []) as Array<{ key: string }>).map((theme) => theme.key));

/**
 * Темы, связи с которыми «Accept» героев и цитат опубликованной версии переносит с сайта: ключ
 * темы, которую убирает ждущее предложение тем хода, не переносится - иначе анализ отбивал бы эти
 * темы висячей ссылкой (решение арбитра 07.12.2026 `T196 | LEGACY-505`).
 */
function keptThemeKeys(data: AnalysisWriteData, stored: StoredBookAnalysis): Set<string> {
  const saved = themeKeysOf(stored.themes);
  const next = pendingThemes(data, stored, true);
  if (!next) return saved;
  const coming = themeKeysOf(next.value);
  return new Set([...saved].filter((key) => coming.has(key)));
}

/**
 * Ждущее решения предложение тем хода - один отбор у `keptThemeKeys` и `removedThemeKeys`.
 * Устаревшее предложение (редактор правил темы, его «Accept» - 409) не решает ничего: у `proposed`
 * отпечаток обязан быть равен отпечатку сохранённых тем (`T219`). `waiting` - итог перегенерации до
 * решения: связи сайта он уже решает (`keptThemeKeys`), снятие ключей - нет (`removedThemeKeys`;
 * флаг `isWaitingIncluded`).
 */
function pendingThemes(
  data: AnalysisWriteData,
  stored: StoredBookAnalysis,
  isWaitingIncluded: boolean,
): AnalysisItem | undefined {
  return data.items.find(
    (item) =>
      item.target === 'themes' &&
      !item.links &&
      ((item.outcome === 'proposed' && item.hash === blockPrint(stored.themes)) ||
        (isWaitingIncluded && item.outcome === 'waiting')) &&
      Array.isArray(item.value),
  );
}

/**
 * Ключи сохранённых тем, которые убирает ждущее неустаревшее предложение тем: из `themeKeys` героев
 * и цитат хода они снимаются - иначе «Accept» тем отбивался бы висячей ссылкой (решение арбитра
 * `T237 | LEGACY-514`, A1).
 */
function removedThemeKeys(data: AnalysisWriteData, stored: StoredBookAnalysis): Set<string> {
  // Только предложение тем: итог перегенерации до решения (`waiting`) ещё не версия тем - его
  // отмена вернула бы тему, а связь уже снята (/qa T237, code-review).
  const next = pendingThemes(data, stored, false);
  return next ? removedKeys(themeKeysOf(stored.themes), themeKeysOf(next.value)) : new Set();
}

/**
 * Ключи тем в `themeKeys` значения героев или цитат, которых нет среди `themes`: записанные, они
 * отбили бы запись висячей ссылкой - например, значение предложения героев с ключом темы, которую
 * уже убрало принятое предложение тем (/qa T237, code-review: темы приняты раньше героев).
 */
function strayThemeKeys(value: unknown, themes: ReadonlySet<string>): Set<string> {
  if (!Array.isArray(value)) return new Set();
  const keys = (value as Array<{ themeKeys?: string[] | null }>).flatMap((v) => v.themeKeys ?? []);
  return new Set(keys.filter((key) => !themes.has(key)));
}

/** Ключи, снимаемые с героев и цитат значения: убираемые предложением тем и висячие. */
function droppedThemeKeys(
  data: AnalysisWriteData,
  stored: StoredBookAnalysis,
  value: unknown,
  themes: ReadonlySet<string>,
): Set<string> {
  return new Set([...removedThemeKeys(data, stored), ...strayThemeKeys(value, themes)]);
}

/**
 * Решение по ждущим блокам шага (`tech.md` §5): блок, который ход вправе писать, - в тело импорта;
 * остальное - предложение. `themeKeys` шага 3 (`tech.md` §2) вливаются в сохранённые `characters`
 * и `keyQuotes` только ключами тем, которые после этой записи есть в анализе: тема ушла в
 * предложение - её ключ не вливается. `facts` собирается целиком: сохранённые подполя и подполя
 * хода (импорт заменяет блок целиком). Блоки `refusal` (К4) - предложения с ошибками.
 */
export function planStep(
  data: AnalysisWriteData,
  step: AnalysisStepNumber,
  state: BlockState,
  language: Language,
  refusal: Refusal | null = null,
  only?: number,
): StepPlan {
  const plan: StepPlan = {
    dto: null,
    values: new Map(),
    writes: [],
    proposals: [],
    empty: [],
    refused: new Map(),
    cut: [],
    orphans: [],
    linked: [],
  };
  const waiting = data.items
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item, index }) =>
        item.outcome === 'waiting' && (only === undefined ? item.step === step : index === only),
    );
  const refusedBlock = (target: AnalysisTarget): boolean =>
    refusal !== null && refusal.blocks.has(blockOfTarget(target));
  // Перегенерация (`F07-1b`, как у пересказа): записанный блок она меняет только предложением,
  // пустой (прошлый ответ не прошёл импорт) - пишет.
  const canWrite = (target: AnalysisTarget): boolean =>
    writable(data, target, state) &&
    !refusedBlock(target) &&
    (only === undefined || compactBlock(targetValue(state.stored, target)) === null);
  // Блок шага 5 с новыми источниками пишется вместе с `sources` (решение арбитра `F07 | F07-2b`,
  // п.1): `sources` ход тоже должен быть вправе писать, а объединение - влезать в предел (круг 3, B);
  // иначе - предложение. Все источники блока уже сохранены - `sources` не меняется, право на них
  // не нужно.
  const canWriteItem = (item: AnalysisItem): boolean => {
    if (!canWrite(item.target)) return false;
    const own = sourcesOf(item, state.stored);
    return !own.adds || (own.fits && writable(data, 'sources', state) && !refusedBlock('sources'));
  };
  const themesItem = waiting.find(({ item }) => !item.links && item.target === 'themes');
  const themeKeys = new Set(
    (themesItem !== undefined && canWrite('themes')
      ? (themesItem.item.value as Array<{ key: string }>)
      : (state.stored.themes ?? [])
    ).map((theme) => theme.key),
  );
  const links = data.themeLinks ?? { characters: {}, keyQuotes: {} };
  for (const { item, index } of waiting) {
    let value: unknown = item.value;
    // Отрезанные `themeKeys` перегенерации - в шаг тем, и только если итог записан (`F07-2b`,
    // хвост г): у предложения их отрежет и запишет «Accept».
    const cut: StepFix[] = only !== undefined ? [] : plan.cut;
    // Перегенерация героев или цитат (`F07-1b`): связи тем шага 3 вливаются заново по ключам.
    if (only !== undefined && !item.links) {
      const drop = droppedThemeKeys(data, state.stored, value, themeKeys);
      value = withThemeLinks(item.target, value, data.themeLinks, themeKeys, cut, drop);
    }
    if (item.links) {
      value = relinked(item.target as LinkBlock, state.stored, links, themeKeys, plan.cut);
      if (value === null) {
        plan.empty.push(index);
        continue;
      }
    }
    plan.values.set(index, value);
    if (canWriteItem(item)) {
      plan.writes.push(index);
      if (cut !== plan.cut) plan.cut.push(...cut);
      continue;
    }
    plan.proposals.push(index);
    // Перегенерация (`F07-1b`, `tech.md` §2): предложение несёт ошибки ссылок слитого объекта -
    // элемент, на который остались ссылки, пропал из нового ответа - `IMPORT_INVALID` с путём поля.
    if (only !== undefined && !(refusal !== null && refusedBlock(item.target))) {
      // Говорящих, которых снимет сам «Accept» (`speakerWrites`), ошибкой не называем.
      const errors = analysisImportErrors(state.stored, {
        ...importBodyOf(item.target, value, state.stored, language),
        ...speakerWrites(data, item, value, state, []),
      });
      if (errors.length > 0) plan.refused.set(index, errors);
    }
    if (refusal !== null && refusedBlock(item.target)) {
      const block = blockOfTarget(item.target);
      const own = refusal.errors.filter((error) => blockOfPath(error) === block);
      // Перегенерация (`F07-1b`): ссылка повисла в чужом блоке (герой пропал из ответа, а цитаты на
      // него остались) - предложение несёт путь этой ссылки (говорящего или героя), а не молчит и не
      // собирает чужие ошибки (`facts.*`, `T259` (г)); шаг хода (К4) - прежний.
      const base =
        only !== undefined && own.length === 0 ? refusalFor(refusal, true, item.target) : own;
      // Говорящих цитат держит одно принимаемое предложение героев - флага нет (`T259` (в)).
      const errors = withoutHeldSpeakers(data, state, base, value);
      if (errors.length > 0 || (base.length === 0 && only === undefined)) {
        plan.refused.set(index, errors);
      }
    }
  }
  if (plan.writes.length === 0) return plan;
  const body: Record<string, unknown> = { language };
  for (const index of plan.writes) {
    const target = data.items[index].target;
    const field = factField(target);
    if (field) {
      const facts = (body.facts ?? { ...(state.stored.facts ?? {}) }) as Record<string, unknown>;
      facts[field] = plan.values.get(index);
      body.facts = facts;
    } else {
      body[target] = plan.values.get(index);
    }
  }
  for (const index of plan.writes) {
    const item = data.items[index];
    // Несколько записываемых блоков с источниками в одном решении копят их, а не затирают: сейчас
    // перегенерация решает один блок (`only`), правило держит и решение шага целиком.
    if (item.pendingSources?.length && sourcesOf(item, state.stored).adds) {
      body.sources = withSources(
        (body.sources as AnalysisSource[] | undefined) ?? state.stored.sources,
        item.pendingSources,
      );
    }
    // Записанные новые темы перегенерации (`F07-2b`): их связи вливаются в героев и цитаты, которыми
    // ход владеет, той же записью; в прочие - предложениями (`applyPlan`), как у «Accept» темы.
    if (only !== undefined && item.target === 'themes' && !item.links) {
      const themes = plan.values.get(index) as Array<{ key: string }>;
      const links = linksOfItem(data, item);
      if (!links) continue;
      const own = themeLinkWrites(data, links, themes, state, plan.cut, refusedBlock);
      Object.assign(body, own.bodies);
      plan.linked.push(...own.linked);
    }
    if (!refusedBlock('keyQuotes')) {
      const speakers = speakerWrites(data, item, plan.values.get(index), state, plan.orphans);
      if (speakers) {
        Object.assign(body, speakers);
        plan.linked.push('keyQuotes');
      }
    }
  }
  plan.dto = body as unknown as UpdateBookAnalysisDto;
  return plan;
}

/**
 * Решение то же: тело записи, разбиение и **значения** - у предложения `themeKeys` значение
 * собрано из блоков версии, и под замком они должны быть те же, что у решения без замка.
 */
function samePlan(a: StepPlan, b: StepPlan): boolean {
  const form = (plan: StepPlan) =>
    stableJson({
      dto: plan.dto,
      values: [...plan.values],
      writes: plan.writes,
      proposals: plan.proposals,
      empty: plan.empty,
      refused: [...plan.refused],
      cut: plan.cut,
      orphans: plan.orphans,
      linked: plan.linked,
    });
  return form(a) === form(b);
}

/** Решение «Accept»: тело записи и блоки связей, которые ход пишет вместе с принятой темой. */
interface AcceptPlan {
  dto: UpdateBookAnalysisDto;
  /** Свои блоки в той же записи: ключ принятой темы вливается (Б), убранный говорящий снят (`T251`). */
  linked: LinkBlock[];
  /** `themeKeys`, отрезанные этой записью по пределу импорта, - `LIMIT_OUT` шага тем (В3). */
  cut: StepFix[];
  /** Снятые говорящие цитат (замена героев или «Accept» самих цитат) - правки шага блока (`T251`). */
  orphans: StepFix[];
  /** Запись несёт новые `sources` (блок шага 5 из перегенерации), и ход владеет ими. */
  sourcesOwned: boolean;
  /**
   * Запись дополняет `sources`, которыми ход не владеет: их отпечаток до записи и дописанные
   * источники - ждущее предложение `sources` переезжает на записанное (`afterForeignSources`, `T219`).
   */
  foreignSources: { before: string; added: AnalysisSource[] } | null;
  /** Опубликованная версия: новые связи тем не вливаются в принятое, а остаются предложением (`T196`). */
  published: boolean;
  /** Цитаты, принятые той же записью, что и герои («Accept all», `quotesPairedWith`, `T259` (з)). */
  pair: { index: number; plan: AcceptPlan } | null;
  /**
   * Чужие блоки героев и цитат, с которых «Accept» тем той же записью снял ключи убранных тем, и
   * их отпечаток до записи: ждущее предложение блока переезжает на записанное (`T243`).
   */
  foreignLinks: Array<{ block: LinkBlock; before: string }>;
}

/**
 * Тело записи принятого предложения: блок или подполе `facts` (остальные подполя - сохранённые:
 * импорт заменяет `facts` целиком). Героям и цитатам - `themeKeys` из связей тем хода по тем
 * темам, что есть в анализе сейчас (А3); блок связей (`links`) уже собран из сохранённого.
 * Принятая тема (решение арбитра `F07 | F07-1b`, Б; `tech.md` §2:35-36) вливает свои ключи в
 * героев и цитаты, которыми ход ещё владеет, той же записью; в прочие - предложениями
 * (`applyAccept`). Опубликованная версия (`T196`): пишется только то, что редактор видел в
 * предложении, - новые связи тем хода в героев и цитаты не вливаются, а становятся предложением;
 * связи, которые уже на сайте у того же героя или той же цитаты, остаются (`keptThemeKeys`).
 * Исключение одно (`T243 | LEGACY-514`, C): «Accept» неустаревшего предложения тем той же записью
 * снимает убираемые им ключи с героев и цитат, которыми ход не владеет (`foreignLinkWrites`).
 */
function acceptPlan(
  data: AnalysisWriteData,
  item: AnalysisItem,
  state: BlockState,
  language: Language,
  pairIndex: number | null = null,
): AcceptPlan {
  const plan = acceptPlanOne(data, item, state, language);
  if (pairIndex === null) return plan;
  const pair = acceptPlanOne(data, data.items[pairIndex], state, language);
  const dto = { ...plan.dto, keyQuotes: pair.dto.keyQuotes };
  return { ...plan, dto, pair: { index: pairIndex, plan: pair } };
}

function acceptPlanOne(
  data: AnalysisWriteData,
  item: AnalysisItem,
  state: BlockState,
  language: Language,
): AcceptPlan {
  const cut: StepFix[] = [];
  const value = item.links
    ? item.value
    : withThemeLinks(
        item.target,
        item.value,
        state.published ? storedLinks(state.stored) : data.themeLinks,
        state.published ? keptThemeKeys(data, state.stored) : themeKeysOf(state.stored.themes),
        cut,
        // Ключ темы, которую убирает ждущее предложение тем или которой в анализе уже нет, из
        // значения не пишется (A1).
        droppedThemeKeys(data, state.stored, item.value, themeKeysOf(state.stored.themes)),
      );
  const dto = importBodyOf(item.target, value, state.stored, language) as unknown as Record<
    string,
    unknown
  >;
  // Источники блока шага 5 из перегенерации - той же записью (решение арбитра `F07 | F07-2b`, п.1).
  const own = sourcesOf(item, state.stored);
  if (own.adds) dto.sources = own.merged;
  let linked: LinkBlock[] = [];
  // Темы из перегенерации несут свои связи (`pendingLinks`); темы шага - связи хода.
  // Предложение тем с `IMPORT_INVALID` (перегенерация убрала связанную тему) ключи у своих блоков
  // не снимает - его «Accept» 409 (решение арбитра `F07 | F07-2b`; `T237 | LEGACY-514`, P). Иначе
  // связей нет - свои блоки всё равно теряют ключи убранных тем (/qa T237, code-review).
  const flagged = item.remarks.some((remark) => remark.code === 'IMPORT_INVALID');
  const themeLinks = linksOfItem(data, item) ?? (flagged ? null : NO_LINKS);
  if (item.target === 'themes' && !item.links && Array.isArray(value) && themeLinks) {
    const own = themeLinkWrites(
      data,
      themeLinks,
      value as Array<{ key: string }>,
      state,
      cut,
      undefined,
      !flagged,
    );
    Object.assign(dto, own.bodies);
    linked = own.linked;
  }
  const foreign = flagged ? [] : foreignLinkWrites(data, item, value, state, linked);
  for (const { block, body } of foreign) dto[block] = body;
  const orphans: StepFix[] = [];
  // Говорящего предложения цитат могла убрать замена героев, принятая раньше (`T251`): без снятия
  // «Accept» отвечал бы 409 до новой платной перегенерации. Герой ждёт решения - не снимаем: 409
  // обратим (сначала принять героев), а потерянный говорящий нет (решение арбитра
  // `T251 | qa-круг-2`). На сайт уходит только виденное (`T196`).
  if (item.target === 'keyQuotes' && !state.published && Array.isArray(value)) {
    const quotes = value as NonNullable<StoredBookAnalysis['keyQuotes']>;
    dto.keyQuotes =
      withoutOrphanSpeakers(
        quotes,
        [...(state.stored.characters ?? []), ...pendingCharacters(data)],
        orphans,
      ) ?? quotes;
  }
  const speakers = speakerWrites(data, item, value, state, orphans);
  if (speakers) {
    Object.assign(dto, speakers);
    linked = ['keyQuotes'];
  }
  return {
    dto: dto as unknown as UpdateBookAnalysisDto,
    linked,
    cut,
    orphans,
    sourcesOwned: own.adds && writable(data, 'sources', state),
    foreignSources:
      own.adds && !writable(data, 'sources', state)
        ? {
            before: blockPrint(targetValue(state.stored, 'sources')),
            added: own.merged.slice((state.stored.sources ?? []).length),
          }
        : null,
    published: state.published,
    pair: null,
    foreignLinks: foreign.map(({ block, before }) => ({ block, before })),
  };
}

/**
 * «Accept» неустаревшего предложения тем: из `themeKeys` героев и цитат, которыми ход не владеет
 * (опубликованная версия, правка редактора), снимаются ключи тем, которые оно убирает, - иначе
 * запись отбивалась бы висячей ссылкой до ручной правки (решение арбитра `T243 | LEGACY-514`, C).
 * Остальное значение блока и ключи тем, которых ход не видел, не трогаются.
 */
function foreignLinkWrites(
  data: AnalysisWriteData,
  item: AnalysisItem,
  value: unknown,
  state: BlockState,
  linked: readonly LinkBlock[],
): Array<{ block: LinkBlock; body: unknown[]; before: string }> {
  if (item.target !== 'themes' || item.links || !Array.isArray(value)) return [];
  // Итог перегенерации тем (`pendingDropped` ещё не взят) чужие блоки не меняет: его «Accept» с
  // висячей ссылкой - 409, как при флаге (решение арбитра `T243 | LEGACY-514`, круг 1, A).
  if (item.pendingDropped) return [];
  const drop = removedKeys(themeKeysOf(state.stored.themes), themeKeysOf(value));
  if (drop.size === 0) return [];
  return LINK_BLOCKS.flatMap((block) => {
    if (linked.includes(block) || writable(data, block, state)) return [];
    const body = relinked(block, state.stored, NO_LINKS, NO_KEYS, [], drop);
    if (body === null) return [];
    return [{ block, body, before: blockPrint(targetValue(state.stored, block)) }];
  });
}

/**
 * Герои предложений хода, по которым редактор ещё не решил (`pendingCastItems`): снятие говорящего
 * («Accept» цитат, `acceptPlan`). Флаг цитат (`withoutHeldSpeakers`) берёт те же предложения, но
 * сужает: одно, `proposed`, свежий отпечаток, без `IMPORT_INVALID`. Устаревшее предложение
 * говорящего **держит** от снятия: его «Accept» - 409 `ANALYSIS_BLOCK_CHANGED`, а потерянный
 * говорящий не возвращается (решение арбитра `T251 | qa-круг-2` Q1 A); флага оно не снимает.
 */
const pendingCharacters = (data: AnalysisWriteData): Array<{ key: string }> =>
  pendingCastItems(data).flatMap((item) => item.value as Array<{ key: string }>);

/**
 * Цитаты, которые «Accept all» принимает вместе с героями (`T259` (з)): замена героев убирает
 * говорящего у цитат редактора, а предложение цитат говорит новым героем - порознь они отбивают друг
 * друга 409 (отдельный «Accept» остаётся 409 с обратимым выходом, `T251 | qa-круг-2` Q1 A). Парой
 * записываются только цитаты, которые без героев отбили бы запись, предложение цитат свежее (отпечаток
 * блока) и все его говорящие есть среди новых героев; версия не опубликована.
 */
function quotesPairedWith(
  data: AnalysisWriteData,
  item: AnalysisItem,
  state: BlockState,
): number | null {
  if (item.target !== 'characters' || item.links || !Array.isArray(item.value)) return null;
  if (state.published || writable(data, 'keyQuotes', state)) return null;
  const cast = new Set((item.value as Array<{ key: string }>).map((hero) => hero.key));
  const stored = state.stored.keyQuotes ?? [];
  if (!stored.some((quote) => quote.speakerKey && !cast.has(quote.speakerKey))) return null;
  const index = data.items.findIndex(
    (other) =>
      other.target === 'keyQuotes' &&
      !other.links &&
      other.outcome === 'proposed' &&
      !other.regen &&
      other.hash === blockPrint(targetValue(state.stored, 'keyQuotes')) &&
      Array.isArray(other.value) &&
      (other.value as Array<{ speakerKey?: string | null }>).every(
        (quote) => !quote.speakerKey || cast.has(quote.speakerKey),
      ),
  );
  return index < 0 ? null : index;
}

/** Ошибка отказа о ссылке героя или говорящего - то, что несёт предложение героев перегенерации. */
const isCastLinkError = (error: string): boolean =>
  blockOfPath(error) === 'characters' || isSpeakerPath(errorPath(error));

/**
 * Ошибки отказа, которые несёт предложение блока `target`: перегенерация - свои ошибки блока и ссылки
 * героев и говорящих (чужие блоки ей не принадлежат), шаг хода - все ошибки отказа (К4).
 */
const refusalFor = (refusal: Refusal, regen: boolean, target: AnalysisTarget): string[] =>
  regen
    ? refusal.errors.filter(
        (error) => blockOfPath(error) === blockOfTarget(target) || isCastLinkError(error),
      )
    : [...refusal.errors];

/**
 * Ошибки отказа блока цитат без «неизвестных говорящих», которых держит предложение героев: флаг
 * `IMPORT_INVALID` на цитатах, пока их говорящий ждёт решения, ложный - сначала «Accept» героев
 * (`T256 | (а)-(в)` Q2 B, `T259` (в)). Держит только **одно** принимаемое предложение героев
 * (`proposed`, без `regen`, без `IMPORT_INVALID`) с верным отпечатком сохранённых героев и только если
 * оно держит **всех** говорящих блока; иначе - все ошибки как есть.
 */
function withoutHeldSpeakers(
  data: AnalysisWriteData,
  state: BlockState,
  errors: readonly string[],
  quotes: unknown,
): string[] {
  // Говорящий - у цитаты по номеру из пути ошибки, а не из текста сообщения проверки ссылок.
  const speakerOf = (error: string): string | null | undefined => {
    const index = speakerPathIndex(errorPath(error));
    if (index === null || !Array.isArray(quotes)) return undefined;
    return (quotes[index] as { speakerKey?: string | null } | undefined)?.speakerKey ?? null;
  };
  const speakers = errors.map(speakerOf);
  if (!speakers.some((key) => typeof key === 'string')) return [...errors];
  const holders = pendingCastItems(data);
  const [holder] = holders;
  if (
    holders.length !== 1 ||
    holder.outcome !== 'proposed' ||
    holder.regen ||
    holder.hash !== blockPrint(targetValue(state.stored, 'characters')) ||
    holder.remarks.some((remark) => remark.code === 'IMPORT_INVALID')
  ) {
    return [...errors];
  }
  const cast = new Set((holder.value as Array<{ key: string }>).map((hero) => hero.key));
  const held = speakers.every((key) => typeof key !== 'string' || cast.has(key));
  return held ? errors.filter((_, i) => typeof speakers[i] !== 'string') : [...errors];
}

/**
 * Запись героев заменяет блок целиком: сохранённые цитаты с говорящим, которого среди новых героев
 * нет, отбили бы её висячей ссылкой (решение арбитра `T251`). Цитатами владеет ход - говорящий
 * снимается той же записью; цитаты редактора и опубликованная версия не трогаются - там остаётся
 * отказ (`IMPORT_INVALID` или 409). Одно правило у `planStep` и `acceptPlan`; нечего снимать - `null`.
 */
function speakerWrites(
  data: AnalysisWriteData,
  item: AnalysisItem,
  value: unknown,
  state: BlockState,
  fixes: StepFix[],
): Pick<StoredBookAnalysis, 'keyQuotes'> | null {
  if (item.target !== 'characters' || item.links || !Array.isArray(value)) return null;
  if (!writable(data, 'keyQuotes', state)) return null;
  const cast = value as Array<{ key: string }>;
  const keyQuotes = withoutOrphanSpeakers(state.stored.keyQuotes ?? [], cast, fixes);
  return keyQuotes && { keyQuotes };
}

/**
 * Связи записываемых тем в героев и цитаты, которыми ход вправе писать (решение арбитра
 * `F07 | F07-1b`, Б): тела блоков в ту же запись. Одно правило у записи хода (`planStep`) и у
 * «Accept» (`acceptPlan`); `refused` - блоки, которым анализ отказал (К4), в запись не идут.
 */
function themeLinkWrites(
  data: AnalysisWriteData,
  links: ThemeLinks,
  themes: ReadonlyArray<{ key: string }>,
  state: BlockState,
  cut: StepFix[],
  refused: (block: LinkBlock) => boolean = () => false,
  isDropAllowed = true,
): { bodies: Partial<Record<LinkBlock, unknown[]>>; linked: LinkBlock[] } {
  const keys = new Set(themes.map((theme) => theme.key));
  // Блоки, которыми ход владеет, теряют ключи убранных тем той же записью (`T237`, Границы п.4).
  const drop = isDropAllowed ? removedKeys(themeKeysOf(state.stored.themes), keys) : NO_KEYS;
  const bodies: Partial<Record<LinkBlock, unknown[]>> = {};
  const linked: LinkBlock[] = [];
  for (const block of LINK_BLOCKS) {
    if (!writable(data, block, state) || refused(block)) continue;
    const next = relinked(block, state.stored, links, keys, cut, drop);
    if (next !== null) {
      bodies[block] = next;
      linked.push(block);
    }
  }
  return { bodies, linked };
}

/**
 * После записи тем (ходом или «Accept»): блоки связей, записанные вместе с ними, - на записанном
 * содержимом; прочие получают предложение связей (Б). Одно правило у `applyPlan` и `applyAccept`.
 */
function afterThemesWrite(
  data: AnalysisWriteData,
  links: ThemeLinks,
  saved: StoredBookAnalysis,
  linked: readonly LinkBlock[],
  skip: number,
): AnalysisWriteData {
  const keys = new Set((saved.themes ?? []).map((theme) => theme.key));
  let next = data;
  for (const block of LINK_BLOCKS) {
    next = linked.includes(block)
      ? afterOwnWrite(next, block, saved, skip)
      : syncLinks(next, block, saved, links, keys, skip, true);
  }
  return next;
}

/**
 * Свои блоки героев и цитат, записанные вместе с темами (ключи убранных тем сняты) или с героями
 * (убранные говорящие сняты, `speakerWrites`), - как после своей записи: предложения на них сверяются с записанным (`afterOwnWrite`).
 */
function afterLinkedWrite(
  data: AnalysisWriteData,
  linked: readonly LinkBlock[],
  saved: StoredBookAnalysis,
  skip: number,
): AnalysisWriteData {
  return linked.reduce((next, block) => afterOwnWrite(next, block, saved, skip), data);
}

/**
 * После записи `sources` ходом или «Accept» блока шага 5: ход владел блоком - он и дальше его
 * (`written`), предложения `sources` - на записанном.
 */
function afterSourcesWrite(
  data: AnalysisWriteData,
  saved: StoredBookAnalysis,
  skip: number,
): AnalysisWriteData {
  return afterOwnWrite(
    { ...data, written: { ...data.written, sources: blockPrint(targetValue(saved, 'sources')) } },
    'sources',
    saved,
    skip,
  );
}

/**
 * «Accept» блока шага 5 дописал `sources`, которыми ход не владеет: ждущее предложение `sources`,
 * снятое с прежнего блока, сверяется с записанным - иначе его «Accept» отвечал бы 409
 * `ANALYSIS_BLOCK_CHANGED` из-за записи самого хода. Его значение получает дописанные источники:
 * импорт заменяет блок целиком, и «Accept» без них стёр бы то, что сейчас записал сам ход.
 * Предложение с другим отпечатком (редактор правил `sources` сам) не трогается: оно и правда
 * устарело (`T219`, `LEGACY-514`).
 */
function afterForeignSources(
  data: AnalysisWriteData,
  sources: { before: string; added: AnalysisSource[] },
  saved: StoredBookAnalysis,
): AnalysisWriteData {
  return withPrintMoved(data, 'sources', sources.before, saved, (proposal) => ({
    ...proposal,
    value: withSources(proposal.value as AnalysisSource[] | null, sources.added),
  }));
}

/**
 * Блок `target` изменил сам ход: обычное предложение этого блока, снятое с отпечатка `before`
 * (или прежнее предложение под ждущей перегенерацией), получает отпечаток записанного блока и,
 * если нужно, новое значение (`rebase`). Предложение с другим отпечатком - правка редактора между
 * ними - не трогается. Одно правило у `afterLinksAccept` и `afterForeignSources`.
 */
function withPrintMoved(
  data: AnalysisWriteData,
  target: AnalysisTarget,
  before: string | null,
  saved: StoredBookAnalysis,
  rebase: (proposal: AnalysisItem) => AnalysisItem = (proposal) => proposal,
): AnalysisWriteData {
  const hash = blockPrint(targetValue(saved, target));
  return {
    ...data,
    items: data.items.map((other) => {
      if (other.links || other.target !== target) return other;
      if (other.outcome === 'proposed') {
        return other.hash === before ? { ...rebase(other), hash } : other;
      }
      const previous = other.regen?.previous;
      return other.outcome === 'waiting' &&
        other.regen &&
        previous?.outcome === 'proposed' &&
        !previous.links &&
        previous.hash === before
        ? { ...other, regen: { ...other.regen, previous: { ...rebase(previous), hash } } }
        : other;
    }),
  };
}

/**
 * Правки кода, сделанные самой записью: отрезанные `themeKeys` - шагу тем, снятые говорящие -
 * шагу `step`. Одно правило у `applyPlan` и `applyAccept`.
 */
const withWriteFixes = (
  steps: AnalysisWriteData['steps'],
  plan: Pick<StepPlan, 'cut' | 'orphans'>,
  step: AnalysisStepNumber,
): AnalysisWriteData['steps'] =>
  withStepFixes(withStepFixes(steps, THEMES_STEP, plan.cut), step, plan.orphans);

/**
 * Данные хода после записи «Accept» (`saved` - перечитанные блоки): предложение принято; блоки
 * связей, записанные вместе с темой, - в `written`; предложения связей тронутых блоков
 * пересобраны на записанном блоке (`syncLinks`): иначе их хэш, снятый с прежнего блока, отбил бы
 * следующий «Accept» и «Accept all» своим же ходом. Принятая тема рождает предложения связей у
 * блоков, которыми ход не владеет (Б).
 */
function applyAccept(
  data: AnalysisWriteData,
  index: number,
  plan: AcceptPlan,
  saved: StoredBookAnalysis,
): AnalysisWriteData {
  const first = applyAcceptOne(data, index, plan, saved);
  return plan.pair ? applyAcceptOne(first, plan.pair.index, plan.pair.plan, saved) : first;
}

function applyAcceptOne(
  data: AnalysisWriteData,
  index: number,
  plan: AcceptPlan,
  saved: StoredBookAnalysis,
): AnalysisWriteData {
  const item = data.items[index];
  const accepted = withRegenTaken(
    withItem(data, index, { outcome: 'accepted' }),
    index,
    targetValue(saved, item.target),
  );
  const written = { ...accepted.written };
  for (const block of plan.linked) written[block] = blockPrint(targetValue(saved, block));
  let next: AnalysisWriteData = {
    ...accepted,
    written,
    steps: withWriteFixes(withCastSpeakersCleared(accepted.steps, item), plan, item.step),
  };
  // `sources` записаны «Accept» блока шага 5 или самого `sources`: соседи сверяют записанное.
  if (plan.sourcesOwned) next = afterSourcesWrite(next, saved, index);
  else if (plan.foreignSources) next = afterForeignSources(next, plan.foreignSources, saved);
  // Чужие герои и цитаты потеряли ключи убранных тем этой же записью (`T243`).
  for (const { block, before } of plan.foreignLinks)
    next = withPrintMoved(next, block, before, saved);
  if (item.links) next = afterLinksAccept(next, item, saved);
  // Принятые темы перегенерации уже вошли в связи хода (`withRegenTaken`).
  const links = next.themeLinks;
  // Связей нет - свои блоки, потерявшие ключи убранных тем, всё равно записаны (/qa T237).
  if (!links) return afterLinkedWrite(next, plan.linked, saved, index);
  if (item.target === 'themes' && !item.links) {
    return afterThemesWrite(next, links, saved, plan.linked, index);
  }
  // Вместе с героями записаны цитаты без снятых говорящих (`speakerWrites`).
  if (!item.links) next = afterLinkedWrite(next, plan.linked, saved, index);
  if (isLinkBlock(item.target) && !plan.linked.includes(item.target)) {
    const themeKeys = new Set((saved.themes ?? []).map((theme) => theme.key));
    // Последние связи блока редактор отбросил: «Accept» героев и цитат их заново не предлагает (`T196`).
    const last = next.items.filter((other) => other.links && other.target === item.target).pop();
    const create = plan.published && !item.links && last?.outcome !== 'discarded';
    next = syncLinks(next, item.target, saved, links, themeKeys, index, create);
  }
  return next;
}

/**
 * Принято предложение связей: блок изменил сам ход, и обычное предложение того же блока сверяется
 * с записанным, иначе его «Accept» отбивался бы 409 до новой перегенерации. Только при том же
 * хэше, что у принятых связей: он сверен под замком, значит, правки редактора между ними не было
 * (решение арбитра 07.12.2026 `T196 | LEGACY-505`).
 */
function afterLinksAccept(
  data: AnalysisWriteData,
  links: AnalysisItem,
  saved: StoredBookAnalysis,
): AnalysisWriteData {
  return withPrintMoved(data, links.target, links.hash, saved);
}

/**
 * Ход записал владеемый блок (тема влила ключи; итог перегенерации - в пустой блок): все
 * предложения этой единицы записи - на записанном содержимом. Обычные получают его хэш (иначе
 * «Accept» отбил бы их 409 навсегда - блок менял сам ход), предложения связей пересобираются
 * (`syncLinks`).
 */
export function afterOwnWrite(
  data: AnalysisWriteData,
  target: AnalysisTarget,
  saved: StoredBookAnalysis,
  skip: number,
): AnalysisWriteData {
  const hash = blockPrint(targetValue(saved, target));
  const next = {
    ...data,
    items: data.items.map((other, i) => {
      if (i === skip || other.links || other.target !== target) return other;
      if (other.outcome === 'proposed') return { ...other, hash };
      // Итог перегенерации ждёт решения (`hash` пуст): прежнее предложение в `regen.previous` вернётся
      // отменой (`withoutRegen`) и должно сверяться с записанным блоком, а не с тем, что был до записи.
      const previous = other.regen?.previous;
      return other.outcome === 'waiting' &&
        other.regen &&
        previous?.outcome === 'proposed' &&
        !previous.links
        ? { ...other, regen: { ...other.regen, previous: { ...previous, hash } } }
        : other;
    }),
  };
  if (!data.themeLinks || !isLinkBlock(target)) return next;
  const themeKeys = new Set((saved.themes ?? []).map((theme) => theme.key));
  return syncLinks(next, target, saved, data.themeLinks, themeKeys, skip, false);
}

/**
 * Предложения связей тем блока `block` на записанном блоке: добавлять нечего - предложение
 * снимается (`none`); иначе - новое содержимое и хэш записанного блока.
 * `create` - нет предложения, а ключи есть: новое предложение связей (на месте снятого `none`).
 */
function syncLinks(
  data: AnalysisWriteData,
  block: LinkBlock,
  saved: StoredBookAnalysis,
  links: ThemeLinks,
  themeKeys: ReadonlySet<string>,
  skip: number,
  create: boolean,
): AnalysisWriteData {
  const value = relinked(block, saved, links, themeKeys, []);
  const hash = blockPrint(targetValue(saved, block));
  const items = [...data.items];
  let found = false;
  items.forEach((link, i) => {
    if (i === skip || !link.links || link.target !== block || link.outcome !== 'proposed') return;
    found = true;
    // Добавлять нечего (ключи уже в блоке или темы ещё нет): предложение снимается (`none`); тема,
    // принятая позже, родит его заново на этом месте (`create`).
    items[i] =
      value === null ? { ...link, outcome: 'none', value: null } : { ...link, value, hash };
  });
  if (!found && create && value !== null) {
    const proposal: AnalysisItem = {
      target: block,
      step: THEMES_STEP,
      verdict: 'ok',
      remarks: [],
      review: null,
      outcome: 'proposed',
      hash,
      value,
      failedReason: null,
      links: true,
      regen: null,
      regenFailedReason: null,
    };
    const spare = items.findIndex(
      (link) => link.links && link.target === block && link.outcome === 'none',
    );
    if (spare >= 0) items[spare] = { ...items[spare], ...proposal };
    else items.push(proposal);
  }
  return { ...data, items };
}

/** Тело импорта с одним блоком: подполе `facts` - в сохранённые подполя (импорт заменяет блок целиком). */
export function importBodyOf(
  target: AnalysisTarget,
  value: unknown,
  stored: StoredBookAnalysis,
  language: Language,
): UpdateBookAnalysisDto {
  const body: Record<string, unknown> = { language };
  const field = factField(target);
  if (field) body.facts = { ...(stored.facts ?? {}), [field]: value };
  else body[target] = value;
  return body as unknown as UpdateBookAnalysisDto;
}

/** Сколько раз решение пересобирается, если блоки поменялись между чтением и замком. */
export const PLAN_ATTEMPTS = 3;

export type SettleOutcome = 'settled' | 'gone';

/** Ошибки отказа проверки ссылок (`validateMerged`): `<путь>: <сообщение>`. */
function refusalErrors(error: BadRequestException): string[] {
  const body = error.getResponse() as { message?: unknown };
  const message = body.message;
  if (Array.isArray(message)) return message.filter((m): m is string => typeof m === 'string');
  return [typeof message === 'string' ? message : error.message];
}

/**
 * Отказ записи блока анализа (400 проверки ссылок `saveGuarded`) - 409 `ANALYSIS_WRITE_REFUSED`
 * с ошибками: одно тело на «Accept» хода анализа и хода «Revise» (`F10-1`).
 */
export function analysisWriteRefused(error: BadRequestException): ConflictException {
  const errors = refusalErrors(error);
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: ANALYSIS_WRITE_REFUSED,
    message: `The analysis refused this block: ${errors.join('; ')}`,
    errors,
  });
}

/**
 * Запись хода анализа в блоки версии (`features/F07-analysis-autofill/tech.md` §5): решение и
 * запись - в одной транзакции под замком анализа, тем же телом, что импорт `F03`
 * (`BookAnalysisService.saveGuarded`, решение арбитра `F07 | F07-1`, В5). Данные хода тоже пишутся
 * только под этим замком и под замком своей строки.
 */
@Injectable()
export class AnalysisWriteFields {
  constructor(
    private readonly prisma: PrismaService,
    private readonly analyses: BookAnalysisService,
    private readonly seoUsage: SeoUsageService,
  ) {}

  /** Блоки версии; `lock` - строка версии `FOR NO KEY UPDATE`: публикация не проскочит до записи. */
  async state(tx: Db, bookVersionId: string, lock = false): Promise<BlockState> {
    if (lock) {
      await lockVersionRow(tx, bookVersionId);
    }
    const [version, row] = await Promise.all([
      tx.bookVersion.findUnique({ where: { id: bookVersionId }, select: { status: true } }),
      tx.bookAnalysis.findUnique({ where: { bookVersionId }, select: BOOK_ANALYSIS_SELECT }),
    ]);
    return {
      published: version?.status === 'published',
      stored: row ? readStoredAnalysis(row) : EMPTY_BOOK_ANALYSIS,
    };
  }

  /** Право хода на блоки и отпечатки блоков на старте (`tech.md` §5); `tx` - под замком анализа. */
  async ownership(
    tx: Db,
    bookVersionId: string,
  ): Promise<Pick<AnalysisWriteData, 'owns' | 'written'>> {
    const state = await this.state(tx, bookVersionId);
    const owns: AnalysisWriteData['owns'] = {};
    const written: AnalysisWriteData['written'] = {};
    for (const target of ANALYSIS_TARGETS) {
      const value = targetValue(state.stored, target);
      // Пусто - как у импорта (`mergeAnalysis` пишет через `compactBlock`): нет блока после сжатия.
      owns[target] = !state.published && compactBlock(value) === null;
      written[target] = blockPrint(value);
    }
    return { owns, written };
  }

  /** Данные хода без замка - только для чтения перед решением под замком. */
  async read(row: Pick<ContentDraft, 'id'>, gate: AnalysisGate): Promise<AnalysisWriteData | null> {
    const found = await this.prisma.contentDraft.findUnique({ where: { id: row.id } });
    if (!found || found.kind !== 'analysis_write') return null;
    const data = readAnalysisData(found.data);
    return gate.allows(found, data) ? data : null;
  }

  /**
   * Правка данных хода под замком анализа и строки; `fn` получает `tx` этой транзакции - чтение
   * анализа под тем же замком; `fn` вернул `null` - не писать (`written: false`); не прошёл
   * `gate` - `null`.
   */
  async mutate(
    row: Pick<ContentDraft, 'id' | 'bookVersionId'>,
    gate: AnalysisGate,
    fn: (
      data: AnalysisWriteData,
      tx: Db,
    ) => AnalysisWriteData | null | Promise<AnalysisWriteData | null>,
  ): Promise<MutateResult | null> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockBookAnalysis(tx, row.bookVersionId);
        const current = await this.locked(tx, row.id, gate);
        if (!current) return null;
        const next = await fn(current, tx);
        if (!next) return { data: current, written: false };
        await this.save(tx, row.id, gate, next);
        return { data: next, written: true };
      }, BOOK_ANALYSIS_TX_OPTIONS);
    } catch (error) {
      if (error instanceof AnalysisRunGone) return null;
      throw error;
    }
  }

  /**
   * `CORE_MISSING` после шага 3 (К5): по анализу, прочитанному под замком анализа в той же
   * транзакции, что запись флага (Б3, `L-019`), - флаг шага 3, и для упавшего шага 3 тоже; прежний
   * флаг снимается. Идемпотентно: повтор после обрыва ставит тот же флаг. `null` - ход больше
   * не принимает запись.
   */
  async markCore(
    row: Pick<ContentDraft, 'id' | 'bookVersionId'>,
    gate: AnalysisGate,
  ): Promise<true | null> {
    const saved = await this.mutate(row, gate, async (data, tx) => {
      const remark = coreRemark((await this.state(tx, row.bookVersionId)).stored);
      return {
        ...data,
        steps: data.steps.map((s) => {
          if (s.step !== CORE_STEP) return s;
          const remarks = [...s.remarks.filter((r) => r.code !== 'CORE_MISSING')];
          if (remark) remarks.push(remark);
          const verdict = s.outcome === 'failed' ? 'failed' : remark ? 'flags' : s.verdict;
          return { ...s, remarks, verdict };
        }),
      };
    });
    return saved ? true : null;
  }

  /**
   * «Accept» предложения хода `ready` (`tech.md` §5): блок пишется тем же телом, что импорт, если
   * его содержимое с момента предложения никто не менял - сверяется хэш блока (подполя `facts`), а
   * не `updatedAt` анализа: ход пишет другие блоки, и это «Accept» не мешает. Не совпало - 409
   * `ANALYSIS_BLOCK_CHANGED` с текущим содержимым. Героям и цитатам вливаются `themeKeys` из связей
   * тем хода (А3). Ссылки не сошлись на слитом объекте - 409 `ANALYSIS_WRITE_REFUSED`.
   * Опубликованная версия - только с подтверждением «прочитано» (`acceptReader`, `T196`).
   */
  async accept(
    row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
    index: number,
    confirm: AcceptConfirm = {},
    {
      noteSeo,
      pair,
    }: {
      noteSeo: boolean;
      /** «Accept all»: подтверждение показанного предложения цитат, которое идёт парой с героями. */
      pair?: (index: number) => AcceptConfirm | null;
    } = { noteSeo: true },
  ): Promise<number | undefined> {
    const { expectedPrint } = confirm;
    const gate = analysisReadyGate;
    // Предложение уже не то, что видел редактор (`T174`, п.2): `hash` - про блок, а не про него.
    const seenAs = (candidate: AnalysisItem, print: string | undefined) =>
      print === undefined || proposalPrint(candidate) === print;
    const seen = (candidate: AnalysisItem) => seenAs(candidate, expectedPrint);
    for (let attempt = 0; attempt < PLAN_ATTEMPTS; attempt++) {
      const data = await this.read(row, gate);
      const item = data?.items[index];
      if (!data || !item || item.outcome !== 'proposed' || item.hash === null) throw notProposed();
      if (item.regen) throw regenInProgress();
      if (!seen(item)) throw proposalChanged();
      const state = await this.state(this.prisma, row.bookVersionId);
      if (blockPrint(targetValue(state.stored, item.target)) !== item.hash) {
        throw blockChanged(targetValue(state.stored, item.target));
      }
      // Предел по факту (решение арбитра `F07 | F07-2b`, круг 3, B): источники изменились до замка -
      // тело (`dto.sources`) разошлось, решение пересобирается и снова приходит сюда.
      if (!sourcesOf(item, state.stored).fits) throw sourcesFull();
      const pairIndex = pair ? quotesPairedWith(data, item, state) : null;
      const pairConfirm = pairIndex !== null && pair ? pair(pairIndex) : null;
      // Цитаты, не те же, что видел редактор, парой не идут: герои принимаются сами (409 по цитатам).
      const pairing =
        pairIndex !== null &&
        pairConfirm !== null &&
        seenAs(data.items[pairIndex], pairConfirm.expectedPrint)
          ? pairIndex
          : null;
      const plan = acceptPlan(data, item, state, row.language, pairing);
      const dto = plan.dto;
      const again = { retry: false };
      let readerId: string | null = null;
      try {
        const written = await this.analyses.saveGuarded(row.bookVersionId, dto, {
          allow: async (tx, before) => {
            const current = await this.locked(tx, row.id, gate);
            const proposal = current?.items[index];
            if (
              !current ||
              !proposal ||
              proposal.outcome !== 'proposed' ||
              proposal.hash !== item.hash
            ) {
              throw notProposed();
            }
            if (proposal.regen) throw regenInProgress();
            if (!seen(proposal)) throw proposalChanged();
            if (blockPrint(targetValue(before, item.target)) !== item.hash) {
              throw blockChanged(targetValue(before, item.target));
            }
            // Тело зависит от прочих блоков (подполя `facts`, темы, право хода на блоки связей):
            // изменились - пересобрать.
            const published = (await this.state(tx, row.bookVersionId, true)).published;
            readerId = await acceptReader(tx, row.bookVersionId, 'analysis', published, confirm);
            // Парные цитаты остались теми же предложениями и тем же блоком: нет - решение без пары.
            if (pairing !== null) {
              const other = current.items[pairing];
              if (
                published ||
                other?.outcome !== 'proposed' ||
                other.regen ||
                other.hash !== data.items[pairing].hash ||
                !seenAs(other, pairConfirm?.expectedPrint) ||
                blockPrint(targetValue(before, 'keyQuotes')) !== other.hash
              ) {
                again.retry = true;
                return false;
              }
            }
            const replanned = acceptPlan(
              current,
              proposal,
              { stored: before, published },
              row.language,
              pairing,
            );
            if (stableJson(replanned.dto) !== stableJson(dto)) {
              again.retry = true;
              return false;
            }
            return true;
          },
          done: async (tx, saved) => {
            const current = await this.locked(tx, row.id, gate);
            if (!current) throw notProposed();
            await this.save(tx, row.id, gate, applyAccept(current, index, plan, saved), readerId);
          },
        });
        if (written) {
          // «Accept all» зовёт с `noteSeo: false` и отмечает SEO один раз после прохода.
          if (noteSeo) await this.noteSeo(row, gate);
          return pairing ?? undefined;
        }
      } catch (error) {
        if (error instanceof AnalysisRunGone) throw notProposed();
        if (error instanceof BadRequestException) throw analysisWriteRefused(error);
        throw error;
      }
      if (!again.retry) break;
    }
    // Тело пересобиралось дольше, чем блоки успокаивались: решение редактора не принято вслепую;
    // в ответе - содержимое блока сейчас.
    const fresh = await this.read(row, gate);
    const target = fresh?.items[index]?.target;
    const now = await this.state(this.prisma, row.bookVersionId);
    throw blockChanged(target ? targetValue(now.stored, target) : null);
  }

  /**
   * «Discard» предложения хода `ready`: блок анализа не трогается, сводка покрытия черновика
   * пересчитывается - отброшенного блока на странице нет (`draftBlocks`, решение
   * `F09 | F09-5 круг 4` F).
   */
  async discardItem(
    row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
    index: number,
  ): Promise<void> {
    const saved = await this.mutate(row, analysisReadyGate, (data) => {
      const item = data.items[index];
      // Идёт перегенерация - её итог вернул бы предложение после «Discard» (как у «Accept»).
      if (item?.regen) throw regenInProgress();
      if (!item || item.outcome !== 'proposed') return null;
      return withItem(data, index, { outcome: 'discarded' });
    });
    // `written: false` - блок уже не предложение (в том числе уже отброшен): повтор - 409, не успех.
    if (!saved?.written) throw notProposed();
    await this.noteDraftCoverage(row, analysisReadyGate);
  }

  /**
   * Ждущие блоки шага - в анализ или в предложения (`tech.md` §5). Решение собирается по чтению
   * без замка и под замком сверяется заново вместе со значениями: разошлось - пересборка. Отказ
   * проверки ссылок (К4): блоки путей ошибок - предложения с `IMPORT_INVALID`, остальные -
   * повторная запись в тех же `PLAN_ATTEMPTS`; путь вне записи или второй отказ - всё
   * предложениями. Версию удалили - исключение наружу.
   */
  async settleStep(
    row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
    gate: AnalysisGate,
    step: AnalysisStepNumber,
    only?: number,
  ): Promise<SettleOutcome> {
    const outcome = await this.settlePlanned(row, gate, step, only);
    if (outcome === 'settled') await this.noteSeo(row, gate);
    return outcome;
  }

  /**
   * SEO после записи хода (`F09-5`, `tech.md` §6): сводка покрытия ключей раздела черновиком хода
   * (`merged` - одной страницей) в данные хода - только при ключах; затем отметка `usage` у строк
   * ядра по принятому тексту - после коммита записи, своей транзакцией, а не внутри чужой. Сбой
   * учёта не отменяет записанный шаг или «Accept»: отметка пересчитается следующей записью.
   */
  async noteSeo(
    row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
    gate: AnalysisGate,
  ): Promise<void> {
    await this.noteDraftCoverage(row, gate);
    await this.seoUsage.refreshQuietly(row.bookVersionId, 'analysis');
  }

  /**
   * Сводка черновика хода в его данные под замком строки; ключей не стало - прежняя сводка
   * снимается (`withSeoCoverage`). Ключи ядра читаются тем же `tx` (B09): второе соединение пула
   * внутри замка не берётся. Сбой запроса в `tx` обрывает транзакцию целиком, поэтому обёртка
   * сбоя (`SeoUsageService.quietly`) стоит вокруг всей транзакции: текст шага или «Accept» уже
   * записан своей транзакцией и отменяться не должен. Той же сводкой - `QUOTE_KEY_MISSING` у «Главной
   * мысли» (`quoteKeyRemark`, решение арбитра `F09 | F09-12` В2).
   */
  private async noteDraftCoverage(
    row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
    gate: AnalysisGate,
  ): Promise<void> {
    await this.seoUsage.quietly(`analysis run ${row.id}`, () =>
      this.mutate(row, gate, async (data, tx) => {
        const { coverage, names } = await this.seoUsage.draftCoverageWithNames(
          row.bookVersionId,
          row.language,
          'analysis',
          [analysisPage(draftBlocks(data))],
          { db: tx },
        );
        const remark =
          names && isQuoteKeyExpected(data)
            ? quoteKeyRemark(coverage, seoRuleContextOf(row.language, names))
            : null;
        // `null` - писать нечего (`withSeoCoverage`); замечание, которое надо поставить или снять, - пишется.
        const covered = withSeoCoverage(data, coverage);
        const marked = withQuoteKeyRemark(covered ?? data, remark);
        return marked === (covered ?? data) ? covered : marked;
      }),
    );
  }

  /** Тело `settleStep`: запись ждущих блоков шага или предложения. */
  private async settlePlanned(
    row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
    gate: AnalysisGate,
    step: AnalysisStepNumber,
    only?: number,
  ): Promise<SettleOutcome> {
    let refusal: Refusal | null = null;
    for (let attempt = 0; attempt < PLAN_ATTEMPTS; attempt++) {
      const data = await this.read(row, gate);
      if (!data) return 'gone';
      const plan = planStep(
        data,
        step,
        await this.state(this.prisma, row.bookVersionId),
        row.language,
        refusal,
        only,
      );
      if (plan.dto === null) {
        const done = await this.settleWithout(row, gate, step, 'plain', refusal, only);
        if (done !== 'replan') return done;
        continue;
      }
      const dto = plan.dto;
      const attemptRefusal = refusal;
      // Держатель, а не `let`: присваивания в замыканиях сужение типа не видит.
      const result: { outcome: SettleOutcome | 'replan'; existing: StoredBookAnalysis } = {
        outcome: 'replan',
        existing: EMPTY_BOOK_ANALYSIS,
      };
      try {
        await this.analyses.saveGuarded(row.bookVersionId, dto, {
          allow: async (tx, before) => {
            result.existing = before;
            const current = await this.locked(tx, row.id, gate);
            if (!current) {
              result.outcome = 'gone';
              return false;
            }
            const published = (await this.state(tx, row.bookVersionId, true)).published;
            const again = planStep(
              current,
              step,
              { stored: before, published },
              row.language,
              attemptRefusal,
              only,
            );
            return samePlan(plan, again);
          },
          done: async (tx, saved) => {
            const current = await this.locked(tx, row.id, gate);
            if (!current) throw new AnalysisRunGone();
            const next = applyPlan(current, plan, result.existing, saved);
            await this.save(tx, row.id, gate, next);
            result.outcome = 'settled';
          },
        });
      } catch (error) {
        if (error instanceof AnalysisRunGone) return 'gone';
        if (!(error instanceof BadRequestException)) throw error;
        const errors = refusalErrors(error);
        const written = new Set(Object.keys(dto).filter((key) => key !== 'language'));
        const blocks = new Set(errors.map(blockOfPath));
        const outside = [...blocks].some((block) => !written.has(block));
        if (refusal !== null || outside) {
          return this.finalWithout(row, gate, step, { blocks: written, errors }, only);
        }
        refusal = { blocks, errors };
        continue;
      }
      if (result.outcome !== 'replan') return result.outcome;
    }
    // Блоки меняют быстрее, чем ход решает: всё ждущее - предложением, без записи.
    return this.finalWithout(row, gate, step, refusal, only);
  }

  private async finalWithout(
    row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
    gate: AnalysisGate,
    step: AnalysisStepNumber,
    refusal: Refusal | null,
    only?: number,
  ): Promise<SettleOutcome> {
    const done = await this.settleWithout(row, gate, step, 'force', refusal, only);
    return done === 'replan' ? 'settled' : done;
  }

  /**
   * Шаг без записи блоков: только предложения, решение собирается под замком из блоков,
   * прочитанных под ним. `plain` - появилась запись - `replan`; `force` - всё предложением (версия
   * как опубликованная), блоки, которые иначе писались бы, - с ошибками отказа `refusal`.
   */
  private async settleWithout(
    row: Pick<ContentDraft, 'id' | 'bookVersionId' | 'language'>,
    gate: AnalysisGate,
    step: AnalysisStepNumber,
    kind: 'plain' | 'force',
    refusal: Refusal | null,
    only?: number,
  ): Promise<SettleOutcome | 'replan'> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockBookAnalysis(tx, row.bookVersionId);
        const current = await this.locked(tx, row.id, gate);
        if (!current) return 'gone';
        const state = await this.state(tx, row.bookVersionId, true);
        const real = planStep(current, step, state, row.language, refusal, only);
        if (kind === 'plain' && real.dto !== null) return 'replan';
        const all =
          kind === 'force'
            ? planStep(current, step, { ...state, published: true }, row.language, refusal, only)
            : real;
        if (kind === 'force') {
          const regen = only !== undefined;
          for (const index of real.writes) {
            const target = current.items[index].target;
            if (refusal !== null) all.refused.set(index, refusalFor(refusal, regen, target));
          }
          if (regen) {
            // Принудительный план считает блоки опубликованными: `speakerWrites` в нём молчит, и
            // ошибки сирот у предложений перегенерации - ложные (`T259` (г)). Записываемый блок
            // теряет только их (говорящих снимет сама запись), прочие ошибки остаются; остальные
            // предложения берут флаги настоящего плана.
            const fixed = real.linked.includes('keyQuotes');
            for (const index of all.proposals) {
              const flags = real.writes.includes(index)
                ? (all.refused.get(index) ?? []).filter(
                    (error) => !(fixed && isSpeakerPath(errorPath(error))),
                  )
                : (real.refused.get(index) ?? []);
              if (flags.length > 0) all.refused.set(index, flags);
              else all.refused.delete(index);
            }
          }
        }
        await this.save(tx, row.id, gate, applyPlan(current, all, state.stored, null));
        return 'settled';
      }, BOOK_ANALYSIS_TX_OPTIONS);
    } catch (error) {
      if (error instanceof AnalysisRunGone) return 'gone';
      throw error;
    }
  }

  /** Строка хода под замком `FOR UPDATE` в транзакции `tx`; не прошла `gate` - `null`. */
  private async locked(tx: Db, id: string, gate: AnalysisGate): Promise<AnalysisWriteData | null> {
    await tx.$queryRaw`SELECT "id" FROM "ContentDraft" WHERE "id" = ${id} FOR UPDATE`;
    const row = await tx.contentDraft.findUnique({ where: { id } });
    if (!row || row.kind !== 'analysis_write') return null;
    const data = readAnalysisData(row.data);
    return gate.allows(row, data) ? data : null;
  }

  /** Данные хода - условием своей операции и `building`: не совпало - откат транзакции. */
  private async save(
    tx: Db,
    id: string,
    gate: AnalysisGate,
    data: AnalysisWriteData,
    readerId: string | null = null,
  ) {
    const write = async () => {
      const { count } = await tx.contentDraft.updateMany({
        where:
          gate.status === 'building'
            ? { id, status: 'building', operationId: gate.operationId ?? undefined }
            : { id, status: 'ready' },
        data: { data: analysisDataJson(data) },
      });
      if (count !== 1) throw new AnalysisRunGone();
    };
    // Вклад модели в поля версии - по прежним данным под замком анализа (`T184`).
    await saveNotingAutoText(tx, id, 'analysis', data, readAnalysisData, write, readerId);
  }
}

/**
 * Итог решения в данных хода: записанные - `written` и отпечаток блока, перечитанного из базы
 * после записи (Л2); предложения - отпечаток блока до записи, прочитанного под замком: «Accept»
 * сверит содержимое (`tech.md` §5); отказ проверки ссылок (К4) - замечание `IMPORT_INVALID`
 * с путём каждой ошибки; отрезанные `themeKeys` - в правки шага (`LIMIT_OUT`).
 */
export function applyPlan(
  data: AnalysisWriteData,
  plan: StepPlan,
  before: StoredBookAnalysis,
  saved: StoredBookAnalysis | null,
): AnalysisWriteData {
  const items = [...data.items];
  const written = { ...data.written };
  const patch = (index: number, change: Partial<AnalysisItem>) => {
    items[index] = { ...items[index], ...change };
  };
  for (const index of plan.writes) {
    const target = items[index].target;
    const value = saved ? targetValue(saved, target) : plan.values.get(index);
    written[target] = blockPrint(value);
    patch(index, { outcome: 'written', hash: null, value: plan.values.get(index) ?? null });
  }
  for (const index of plan.proposals) {
    const item = items[index];
    const errors = plan.refused.get(index);
    // Источники блока не влезают в сохранённые: флаг `LIMIT_OUT` на `sources`, «Accept» - 409.
    const full = !!item.pendingSources?.length && !sourcesOf(item, before).fits;
    const remarks = [
      ...item.remarks,
      ...(errors ?? []).map((error) =>
        codeRemark('IMPORT_INVALID', errorPath(error), `The analysis refused this write: ${error}`),
      ),
      ...(full
        ? [
            codeRemark(
              'LIMIT_OUT',
              'sources',
              `The list of sources is full (at most ${BOOK_ANALYSIS_LIMITS.sources}): free some room or regenerate the block.`,
            ),
          ]
        : []),
    ];
    patch(index, {
      outcome: 'proposed',
      hash: blockPrint(targetValue(before, item.target)),
      value: plan.values.get(index) ?? null,
      remarks,
      verdict: errors || full ? 'flags' : item.verdict,
    });
  }
  for (const index of plan.empty) patch(index, { outcome: 'none', value: null });
  // Отрезанные `themeKeys` - всегда ключи тем: правка шага тем, а не шага блока (`F07-2b`, хвост г).
  // Взятый итог цитат снимает прежние причины о говорящих шага героев до причин самой записи (`T259`).
  const taken = plan.writes.reduce(
    (acc, index) => withCastSpeakersCleared(acc, items[index]),
    data.steps,
  );
  const steps = withWriteFixes(taken, plan, CAST_STEP);
  if (saved) {
    for (const block of plan.linked) written[block] = blockPrint(targetValue(saved, block));
  }
  // Записанный итог перегенерации - в `merged` и `droppedQuotes` хода записанным значением
  // (`withRegenTaken`); предложения записанной единицы - на записанном блоке (`afterOwnWrite`).
  return plan.writes.reduce(
    (next, index) => {
      const item = next.items[index];
      const target = item.target;
      const value = saved ? targetValue(saved, target) : plan.values.get(index);
      let taken = withRegenTaken(next, index, value);
      if (!saved) return taken;
      taken = afterOwnWrite(taken, target, saved, index);
      // Источники блока шага 5 записаны вместе с ним: `sources` - запись хода (`F07-2b`).
      if (item.pendingSources?.length && sourcesOf(item, before).adds) {
        taken = afterSourcesWrite(taken, saved, index);
      }
      // Записанные новые темы - как после «Accept» темы.
      const links = taken.themeLinks;
      if (target === 'themes' && !item.links && links) {
        taken = afterThemesWrite(taken, links, saved, plan.linked, index);
      }
      // Вместе с героями записаны цитаты без снятых говорящих (`speakerWrites`).
      if (target === 'characters' && !item.links) {
        taken = afterLinkedWrite(taken, plan.linked, saved, index);
      }
      return taken;
    },
    { ...data, steps, items, written } as AnalysisWriteData,
  );
}

/**
 * У хода свой блок: пункт текста блока (`hasOwnItem`: отклонённый тоже, но не пункт связей тем и не
 * «не записан» - `none`) или блок в `merged`. Тогда «стоит на странице» - только страница сверки,
 * сохранённое не подставляется (решения арбитра `F09 | F09-12 круг 1` Q1, `круг 2` K2, `круг 4` b).
 */
const hasRunBlock = (data: AnalysisWriteData, target: 'keyQuotes' | 'style'): boolean =>
  hasOwnItem(data, target) || data.merged[target] !== undefined;

/**
 * У хода есть пункт текста блока: пункт связей тем (`links`) текстом блока не считается (K2), пункт
 * «не записан» (`none`: сбой импорта или проверки, пустой ответ) - тоже, у хода нет своего текста
 * (решение арбитра `F09 | F09-12 круг 4`, b). Отклонённый редактором (`discarded`) - свой блок (Q1).
 */
const hasOwnItem = (data: AnalysisWriteData, target: AnalysisTarget): boolean =>
  data.items.some((item) => item.target === target && !item.links && item.outcome !== 'none');

/**
 * Ключевые цитаты и стиль, которые шаг 3 и regen «Главной мысли» считают стоящими на странице
 * (`keyQuoteTexts`): блоки страницы сверки (`draftBlocks`, без отклонённых), а у хода без своего
 * блока - сохранённые (решения арбитра `F09 | F09-12 круг 1` Q1, `круг 2` K3). Связи тем
 * (`quotesOf`) берут объединение, не это.
 */
export function pageKeyBlocks(
  data: AnalysisWriteData,
  stored: Pick<StoredBookAnalysis, 'keyQuotes' | 'style'>,
): KeyPage {
  const page = draftBlocks(data);
  const saved = storedKeyPage(stored);
  return {
    keyQuotes: hasRunBlock(data, 'keyQuotes') ? (page.keyQuotes ?? []) : saved.keyQuotes,
    style: hasRunBlock(data, 'style') ? (page.style ?? []) : saved.style,
  };
}

/**
 * Цитатный главный ожидался в цитатах хода: у хода есть пункт `keyQuotes` (не связей тем) или цитаты
 * на странице черновика. Иначе (книга без цитат, ход без шага цитат) - только `primary_missing`, без
 * `QUOTE_KEY_MISSING` (решения арбитра `F09 | F09-12 круг 1` Q2, `круг 2` K2).
 */
function isQuoteKeyExpected(data: AnalysisWriteData): boolean {
  return hasOwnItem(data, 'keyQuotes') || (draftBlocks(data).keyQuotes?.length ?? 0) > 0;
}

/**
 * Текст пункта стоит на странице черновика: не отброшен редактором и не «не записан» - одно правило
 * на страницу сводки (`draftBlocks`) и замечание цитатного главного (`withQuoteKeyRemark`).
 */
const isItemOnPage = (item: Pick<AnalysisItem, 'outcome'>): boolean =>
  item.outcome !== 'discarded' && item.outcome !== 'none';

/** Вердикт пункта после смены замечаний кода: `failed` не трогается, иначе `reviewedVerdict`. */
function verdictAfter(item: AnalysisItem, remarks: readonly DraftRemark[]): AnalysisVerdict {
  return item.verdict === 'failed' ? 'failed' : reviewedVerdict(remarks, item.review);
}

/** Пункт с замечанием кода или без него; менять нечего - тот же пункт. */
function markedItem(item: AnalysisItem, remark: DraftRemark | null): AnalysisItem {
  const rest = item.remarks.filter((r) => r.code !== 'QUOTE_KEY_MISSING');
  const taken = isItemOnPage(item) && item.pendingDropped == null;
  const remarks = [...rest, ...(remark && taken ? [remark] : [])];
  if (stableJson(remarks) === stableJson(item.remarks)) return item;
  return { ...item, remarks, verdict: verdictAfter(item, remarks) };
}

/**
 * `QUOTE_KEY_MISSING` кода у пунктов «Главной мысли» (`quoteKeyRemark`): прежнее снимается, новое
 * ставится пункту, чей текст на странице (`isItemOnPage`) и уже в `merged`: ждущий итог перегенерации
 * (`pendingDropped`) в сводке не учтён, и флаг на нём пометил бы исправление «ключ пропал». У такого
 * пункта замечание сверяется на блоке до итога (`regen.previous`, он на странице): отмена или сбой
 * вернут его со свежим флагом без новой сверки (решение арбитра `F09 | F09-12 круг 3` C2). Вердикт -
 * `verdictAfter` (`ok` только при ответе проверяющей, решение `F06 | F06-1` В5). Идемпотентно: нечего
 * менять - те же данные (тот же объект; на этом стоит `noteDraftCoverage`, он не пишет без перемен).
 */
export function withQuoteKeyRemark(
  data: AnalysisWriteData,
  remark: DraftRemark | null,
): AnalysisWriteData {
  let changed = false;
  const items = data.items.map((item) => {
    if (item.target !== 'mainIdea') return item;
    const previous = item.regen?.previous;
    const before = previous ? markedItem(previous, remark) : null;
    const withPrevious =
      item.regen && previous && before !== previous
        ? { ...item, regen: { ...item.regen, previous: before } }
        : item;
    const next = markedItem(withPrevious, remark);
    if (next === item) return item;
    changed = true;
    return next;
  });
  return changed ? { ...data, items } : data;
}

/**
 * Блоки страницы черновика анализа для сводки покрытия (`F09-5`): итоги шагов (`merged`) без единиц
 * записи, все пункты которых отброшены редактором (`discarded`) или не записаны (`none`) - их текста
 * на странице нет (решение `F09 | F09-5 круг 4` F, как `draftTexts` пересказа и `draftPage` мира).
 * `merged` - вход следующих шагов, сам он не меняется.
 */
export function draftBlocks(data: AnalysisWriteData): StepBlocks {
  const gone = new Map<AnalysisTarget, boolean>();
  for (const item of data.items) {
    // Пункт связей тем своего текста не пишет, он перевязывает сохранённое: единицу записи на странице
    // решают пункты текста (решение арбитра `F09 | F09-12 круг 3` C1).
    if (!('target' in item) || item.links) continue;
    const dead = !isItemOnPage(item);
    gone.set(item.target, (gone.get(item.target) ?? true) && dead);
  }
  let blocks = data.merged;
  for (const [target, dead] of gone) if (dead) blocks = withoutTarget(blocks, target);
  return blocks;
}
