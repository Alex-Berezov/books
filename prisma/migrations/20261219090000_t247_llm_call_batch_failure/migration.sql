-- `T247`, LEGACY-509: причина отказа батча от поставщика рядом с фактом отказа (журнал сервера
-- пропадает при выкате). Только добавляющая, без DEFAULT: прежний образ столбец не пишет.
-- Идемпотентна: оборванный выкат повторяется без ручного `migrate resolve`.

-- AlterTable
ALTER TABLE "LlmCall" ADD COLUMN IF NOT EXISTS "batchFailure" TEXT;
