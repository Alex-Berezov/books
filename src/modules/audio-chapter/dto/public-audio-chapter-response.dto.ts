import { PickType } from '@nestjs/swagger';
import { AudioChapterResponseDto } from './audio-chapter-response.dto';

/**
 * Аудиоглава в публичном списке (`GET /versions/{id}/audio-chapters`): без `transcript`
 * (`LEGACY-518`). Поля перечислены белым списком — те же, что в `PUBLIC_AUDIO_CHAPTER_SELECT`
 * (`src/common/selects/public-audio-chapter.select.ts`), чтобы новая колонка полной формы
 * не появилась в Swagger публичного списка без запроса. Одиночные ручки и админский
 * список отдают полную `AudioChapterResponseDto`.
 */
export class PublicAudioChapterResponseDto extends PickType(AudioChapterResponseDto, [
  'id',
  'bookVersionId',
  'number',
  'title',
  'audioUrl',
  'duration',
  'description',
  'mediaId',
  'createdAt',
  'updatedAt',
] as const) {}
