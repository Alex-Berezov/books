import type { PrismaClient } from '@prisma/client';

/**
 * Пары блока «Вопросы о книге» (`F09-7a`, `books-app-docs/features/F09-seo-core/product.md` §9) на
 * опубликованной английской версии сидовой книги: две пары `read` (вторая — спойлер) и одна
 * `draft`, которой на сайте быть не должно. Id постоянные (UUID v4 — их принимают ручки админки),
 * запись `upsert` по id: повторный прогон сида возвращает пары к исходному виду, а не множит их.
 * Версия, у которой уже есть другие пары (ручные или хода `faq_write`), не трогается: иначе
 * позиции 0..2 задвоятся, а пар станет больше предела 12.
 */
const SEED_FAQ_ITEMS = [
  {
    id: '0f9a7a00-0000-4000-8000-000000000001',
    question: 'Who is the main character of the book?',
    answer: 'Harry Potter, an orphan boy who learns on his eleventh birthday that he is a wizard.',
    isSpoiler: false,
    status: 'read',
  },
  {
    id: '0f9a7a00-0000-4000-8000-000000000002',
    question: 'Who is trying to steal the Philosopher’s Stone?',
    answer: 'Professor Quirrell, who carries Voldemort with him, not Snape as Harry suspects.',
    isSpoiler: true,
    status: 'read',
  },
  {
    id: '0f9a7a00-0000-4000-8000-000000000003',
    question: 'Where does Harry go to school?',
    answer: 'Hogwarts School of Witchcraft and Wizardry.',
    isSpoiler: false,
    status: 'draft',
  },
] as const;

export async function seedFaqSample(prisma: PrismaClient, bookVersionId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const others = await tx.faqItem.count({
      where: { bookVersionId, id: { notIn: SEED_FAQ_ITEMS.map((i) => i.id) } },
    });
    if (others > 0) return;
    for (const [position, { id, ...item }] of SEED_FAQ_ITEMS.entries()) {
      await tx.faqItem.upsert({
        where: { id },
        create: { id, bookVersionId, position, origin: 'editor', keywordIds: [], ...item },
        update: { bookVersionId, position, origin: 'editor', keywordIds: [], ...item },
        select: { id: true },
      });
    }
  });
}
