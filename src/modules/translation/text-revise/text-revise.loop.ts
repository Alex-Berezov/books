import { Language } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { SeoCoverage } from '../../seo-core/seo-coverage';
import { SeoUsageService } from '../../seo-core/seo-usage.service';
import { ShapedRequest } from '../dossier/dossier.prompts';
import { DraftRemark } from '../draft-quality/text-checks';
import { wordCount } from '../draft-quality/text-checks';
import { reviseCodeCheck, ReviseCheckInput, reviseLongText } from './text-revise.checks';
import { ReviseItem } from './text-revise.data';
import { keyPlaces } from './text-revise.keys';
import { ReviseAuthorInput, reviseReviewRequest } from './text-revise.prompts';
import { savedFull } from '../summary-write/summary-sources';
import {
  characterNames,
  pageBuilder,
  promptText,
  reviseSupport,
  storedAnalysis,
} from './text-revise.sources';

/**
 * Вход цикла качества одной цели (`F10-1`): запрос автору по сохранённому тексту на старте
 * (`item.before`, не предложение хода), проверки кодом, запрос проверяющей с опорой вида (В6) и
 * покрытие страницы раздела. Одна сборка на оценку старта и шаг задачи: оценка считает те же
 * запросы, что уйдут модели.
 */
export interface ReviseLoopInput {
  author: ReviseAuthorInput;
  review: (after: string) => ShapedRequest;
  check: (raw: string) => DraftRemark[];
  /** Покрытие страницы раздела с текстом цели; у раздела ядра нет ключей - `null`. */
  coverage: (value: unknown) => SeoCoverage | null;
}

type Subject = Pick<ReviseItem, 'target' | 'before' | 'remark' | 'keywords'>;

/** Предупреждения переспама сводки (`overuse`, `density`) ключами для сверки было/стало. */
const spamOf = (coverage: SeoCoverage | null): string[] =>
  (coverage?.warnings ?? []).flatMap((w) =>
    w.kind === 'overuse'
      ? [`overuse: ${w.phrase}`]
      : w.kind === 'density'
        ? [`density on page ${w.page + 1}`]
        : [],
  );

export async function reviseLoopInput(
  deps: { prisma: PrismaService; seoUsage: SeoUsageService },
  versionId: string,
  language: Language,
  item: Subject,
): Promise<ReviseLoopInput> {
  const { prisma, seoUsage } = deps;
  const { target } = item;
  const seoTarget = target.kind === 'summary' ? 'summary' : 'analysis';
  // Покрытие было/стало - одним правилом с отметкой `usage` (`SeoUsageService.pagesCoverage`):
  // ключи раздела и названия версии читаются один раз на цель.
  const [stored, support, pagesOf, cover, fullText] = await Promise.all([
    storedAnalysis(prisma, versionId),
    reviseSupport(prisma, versionId, target),
    pageBuilder(prisma, versionId, language, target),
    seoUsage.pagesCoverage(versionId, language, seoTarget),
    target.kind === 'summary' && target.part === 'brief'
      ? savedFull(prisma, versionId)
      : Promise.resolve(null),
  ]);
  const coverage = (value: unknown): SeoCoverage | null => {
    if (!cover) return null;
    const { pages, foundPages } = pagesOf(value);
    return cover.of(pages, foundPages);
  };
  const spamBefore = new Set(spamOf(coverage(item.before)));
  const checkInput: ReviseCheckInput = {
    target,
    language,
    before: item.before,
    remark: item.remark,
    names: characterNames(stored),
    briefSource: fullText === null ? null : wordCount(fullText),
    overspam: (after) => spamOf(coverage(after)).filter((w) => !spamBefore.has(w)),
  };
  const before = promptText(target, item.before);
  return {
    author: {
      target,
      language,
      current: before,
      remark: item.remark,
      keys: item.keywords,
      ...keyPlaces(target, item.keywords),
    },
    review: (after) =>
      reviseReviewRequest({
        target,
        language,
        before,
        after,
        remark: item.remark,
        longText: reviseLongText(target, item.before),
        support,
      }),
    check: (raw) => reviseCodeCheck(checkInput, raw),
    coverage,
  };
}
