-- `F09-7a`: блок «Вопросы о книге» (`books-app-docs/features/F09-seo-core/tech.md` §8; решение арбитра
-- `F09 | F09-7a`) - пары `FaqItem` версии и ход `faq_write`.
--
-- Миграция только добавляющая: значение перечисления, два новых типа, новая таблица и индекс; ни `DROP`,
-- ни сужения типа. Новое значение `faq_write` в этой же миграции не используется (`ADD VALUE` вне
-- транзакции его не видит), как в `20261201090000_f09_seo_core_write`.
--
-- Идемпотентна (IF NOT EXISTS, duplicate_object), как `20261130105516_f09_seo_core`: оборванный выкат
-- повторяется без ручного `migrate resolve`.

-- AlterEnum
ALTER TYPE "ContentDraftKind" ADD VALUE IF NOT EXISTS 'faq_write';

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "FaqItemStatus" AS ENUM ('draft', 'read');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "FaqItemOrigin" AS ENUM ('llm', 'editor');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "FaqItem" (
    "id" TEXT NOT NULL,
    "bookVersionId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "isSpoiler" BOOLEAN NOT NULL DEFAULT false,
    "status" "FaqItemStatus" NOT NULL DEFAULT 'draft',
    "origin" "FaqItemOrigin" NOT NULL,
    "keywordIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FaqItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FaqItem_bookVersionId_position_idx" ON "FaqItem"("bookVersionId", "position");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "FaqItem" ADD CONSTRAINT "FaqItem_bookVersionId_fkey" FOREIGN KEY ("bookVersionId") REFERENCES "BookVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
