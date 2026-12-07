-- `T197`, LEGACY-501: `Chapter.updatedAt` - точка сверки ручной правки главы (решение арбитра
-- `T197 | LEGACY-501`). Только добавляющая; DEFAULT нужен прежнему образу: он создаёт главу без колонки.
-- Идемпотентна: оборванный выкат повторяется без ручного `migrate resolve`.

-- AlterTable
ALTER TABLE "Chapter" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
