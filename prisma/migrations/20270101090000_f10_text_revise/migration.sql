-- `F10-1`: ход «Revise» - правка сохранённого текста пересказа и блоков анализа под невзятые ключи
-- ядра и замечание редактора (`books-app-docs/features/F10-text-revision/tech.md` §2) - вид строки
-- `ContentDraft`. Одна открытая строка вида на версию сразу `ready`: частичный индекс строящейся
-- строки (`20261026100000_f05_content_draft`) не задет (решение арбитра `F10 | F10-1` В1).
--
-- Миграция только добавляющая: значение перечисления, ни `DROP`, ни сужения типа. Идемпотентна
-- (`IF NOT EXISTS`), как `20261204090000_f09_seo_meta_write`. `ADD VALUE` не переписывает таблиц.

-- AlterEnum
ALTER TYPE "ContentDraftKind" ADD VALUE IF NOT EXISTS 'text_revise';
