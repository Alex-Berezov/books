-- F09-1: SEO-ядро версии. Только добавляющая: новые типы, таблицы, индексы и внешние ключи.
-- Идемпотентна (IF NOT EXISTS, duplicate_object), как 20261123120000_f08_world_image: оборванный
-- выкат повторяется без ручного migrate resolve.

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "SeoTarget" AS ENUM ('main_meta', 'main_description', 'main_faq', 'summary', 'analysis', 'world', 'world_entity', 'excluded');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "SeoIntent" AS ENUM ('read', 'plot', 'meaning', 'character', 'quote', 'question', 'find', 'offtopic');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "SeoKeywordOrigin" AS ENUM ('template', 'llm', 'dataforseo', 'gsc', 'manual');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "SeoVolumeTier" AS ENUM ('high', 'mid', 'low');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "SeoCore" (
    "id" TEXT NOT NULL,
    "bookVersionId" TEXT NOT NULL,
    "builtAt" TIMESTAMP(3),
    "volumeSource" TEXT,
    "lastCostUsd" DECIMAL(10,4),
    "gscSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SeoCore_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SeoKeyword" (
    "id" TEXT NOT NULL,
    "coreId" TEXT NOT NULL,
    "phrase" TEXT NOT NULL,
    "normalized" TEXT NOT NULL,
    "target" "SeoTarget" NOT NULL,
    "worldEntityId" TEXT,
    "intent" "SeoIntent" NOT NULL,
    "origin" "SeoKeywordOrigin" NOT NULL,
    "volume" INTEGER,
    "volumeCheckedAt" TIMESTAMP(3),
    "tier" "SeoVolumeTier",
    "excludeReason" TEXT,
    "gscImpressions" INTEGER,
    "gscClicks" INTEGER,
    "gscPosition" DECIMAL(6,2),
    "editorLocked" BOOLEAN NOT NULL DEFAULT false,
    "usage" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SeoKeyword_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SeoCore_bookVersionId_key" ON "SeoCore"("bookVersionId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SeoKeyword_coreId_target_idx" ON "SeoKeyword"("coreId", "target");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SeoKeyword_worldEntityId_idx" ON "SeoKeyword"("worldEntityId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SeoKeyword_coreId_normalized_key" ON "SeoKeyword"("coreId", "normalized");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "SeoCore" ADD CONSTRAINT "SeoCore_bookVersionId_fkey" FOREIGN KEY ("bookVersionId") REFERENCES "BookVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "SeoKeyword" ADD CONSTRAINT "SeoKeyword_coreId_fkey" FOREIGN KEY ("coreId") REFERENCES "SeoCore"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "SeoKeyword" ADD CONSTRAINT "SeoKeyword_worldEntityId_fkey" FOREIGN KEY ("worldEntityId") REFERENCES "BookWorldEntity"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
