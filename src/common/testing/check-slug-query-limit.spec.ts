import { dtoFieldErrors } from './dto-field-errors';
import { SLUG_MAX_LENGTH } from '../../shared/validators/slug';
import { CheckAuthorSlugQueryDto } from '../../modules/author/dto/check-slug-query.dto';
import { CheckBookSlugQueryDto } from '../../modules/book/dto/check-slug-query.dto';
import { CheckCategorySlugQueryDto } from '../../modules/category/dto/check-slug-query.dto';
import { CheckPageSlugQueryDto } from '../../modules/pages/dto/check-slug-query.dto';
import { CheckTagSlugQueryDto } from '../../modules/tags/dto/check-slug-query.dto';

/**
 * `LEGACY-437`, `T220`: граница предела длины слага у пяти `check-slug` — 100 проходит, 101 отбивается.
 * Предел здесь держится `@MaxLength(SLUG_MAX_LENGTH)` у каждого DTO.
 */
describe('Check*SlugQueryDto: граница длины слага', () => {
  const base = { lang: 'en' };

  it.each([
    ['CheckAuthorSlugQueryDto', CheckAuthorSlugQueryDto],
    ['CheckBookSlugQueryDto', CheckBookSlugQueryDto],
    ['CheckCategorySlugQueryDto', CheckCategorySlugQueryDto],
    ['CheckPageSlugQueryDto', CheckPageSlugQueryDto],
    ['CheckTagSlugQueryDto', CheckTagSlugQueryDto],
  ] as const)('%s: 100 символов проходит, 101 отбивается', (_name, dto) => {
    const at = dtoFieldErrors(dto as new () => object, {
      ...base,
      slug: 'a'.repeat(SLUG_MAX_LENGTH),
    });
    const over = dtoFieldErrors(dto as new () => object, {
      ...base,
      slug: 'a'.repeat(SLUG_MAX_LENGTH + 1),
    });
    expect(at).not.toContain('slug');
    expect(over).toContain('slug');
  });
});
