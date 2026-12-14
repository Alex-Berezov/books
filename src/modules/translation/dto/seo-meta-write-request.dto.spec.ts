import { BadRequestException, ValidationPipe, type ArgumentMetadata } from '@nestjs/common';
import { SeoMetaWriteEstimateQueryDto, StartSeoMetaWriteDto } from './seo-meta-write-request.dto';

/**
 * Флаг «только мета» (решение `F09 | F09-9 п.7b` 5а) через тот же `ValidationPipe`, что в `main.ts`:
 * строка запроса `true`/`false` — булево, иное — 400, а не полный ход вместо «только мета».
 */
describe('seo meta write request DTOs (F09-9 7b)', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const query: ArgumentMetadata = { type: 'query', metatype: SeoMetaWriteEstimateQueryDto };
  const body: ArgumentMetadata = { type: 'body', metatype: StartSeoMetaWriteDto };

  it('?metaOnly=true and ?metaOnly=false become booleans; no flag stays undefined', async () => {
    await expect(pipe.transform({ metaOnly: 'true' }, query)).resolves.toEqual({ metaOnly: true });
    await expect(pipe.transform({ metaOnly: 'false' }, query)).resolves.toEqual({
      metaOnly: false,
    });
    await expect(pipe.transform({}, query)).resolves.toEqual({});
  });

  it('any other query value is 400', async () => {
    await expect(pipe.transform({ metaOnly: '1' }, query)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('the start body takes a boolean flag with the limit; a string or a number is 400', async () => {
    await expect(pipe.transform({ metaOnly: true, limitUsd: '0.5' }, body)).resolves.toMatchObject({
      metaOnly: true,
      limitUsd: '0.5',
    });
    await expect(pipe.transform({ metaOnly: 'true' }, body)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(pipe.transform({ metaOnly: 1 }, body)).rejects.toBeInstanceOf(BadRequestException);
  });
});
