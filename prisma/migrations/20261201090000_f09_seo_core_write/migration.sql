-- `F09-3`: ход «Build SEO core» (`books-app-docs/features/F09-seo-core/tech.md` §4) - вид строки
-- `ContentDraft` и пометка «нет страницы» у запроса ядра (решение арбитра `F09 | F09-3` Q5).
--
-- Миграция только добавляющая: значение перечисления и колонка со значением по умолчанию, ни `DROP`,
-- ни сужения типа. Идемпотентна (`IF NOT EXISTS`), как `20261117120000_f08_world_write_kind`.
-- `ADD VALUE` не переписывает таблиц и не используется в этой же миграции.

-- AlterEnum
ALTER TYPE "ContentDraftKind" ADD VALUE IF NOT EXISTS 'seo_core_write';

-- AlterTable
ALTER TABLE "SeoKeyword" ADD COLUMN IF NOT EXISTS "noPage" BOOLEAN NOT NULL DEFAULT false;
