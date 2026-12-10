import { ApiProperty, OmitType } from '@nestjs/swagger';
import { PagedAudioChaptersDto } from './paged-audio-chapters.dto';
import { PublicAudioChapterResponseDto } from './public-audio-chapter-response.dto';

/**
 * Ответ публичного списка аудиоглав (`GET /versions/{id}/audio-chapters`): та же обёртка,
 * что у `PagedAudioChaptersDto`, элементы — без `transcript` (`LEGACY-518`).
 */
export class PagedPublicAudioChaptersDto extends OmitType(PagedAudioChaptersDto, ['items']) {
  @ApiProperty({ type: PublicAudioChapterResponseDto, isArray: true })
  items!: PublicAudioChapterResponseDto[];
}
