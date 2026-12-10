import { Prisma } from '@prisma/client';

/**
 * Состав аудиоглавы в публичном списке `GET /versions/:id/audio-chapters` (`LEGACY-518`).
 *
 * Без `transcript`: расшифровку плеер и мир книги не показывают, а вес ответа рос с длиной
 * книги. Список **белый**, а не `omit` — тот же довод, что в `PUBLIC_BOOK_VERSION_SELECT`:
 * новая колонка `AudioChapter` не уедет в этот список, пока её не впишут сюда руками
 * (одиночная `GET /audio-chapters/:id` по-прежнему отдаёт строку целиком).
 * Форма для Swagger — `PublicAudioChapterResponseDto`.
 */
export const PUBLIC_AUDIO_CHAPTER_SELECT = {
  id: true,
  bookVersionId: true,
  number: true,
  title: true,
  audioUrl: true,
  duration: true,
  description: true,
  mediaId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.AudioChapterSelect;
