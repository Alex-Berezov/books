-- `F09-6`: ход «Generate meta from core» (`books-app-docs/features/F09-seo-core/tech.md` §7; решение
-- арбитра `F09 | F09-6` Q3) - вид строки `ContentDraft`.
--
-- Миграция только добавляющая: значение перечисления, ни `DROP`, ни сужения типа. Идемпотентна
-- (`IF NOT EXISTS`), как `20261201090000_f09_seo_core_write`. `ADD VALUE` не переписывает таблиц.

-- AlterEnum
ALTER TYPE "ContentDraftKind" ADD VALUE IF NOT EXISTS 'seo_meta_write';
