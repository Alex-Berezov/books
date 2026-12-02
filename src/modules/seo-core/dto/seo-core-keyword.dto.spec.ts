import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SEO_CORE_LIMITS } from '../seo-core.limits';
import { AddSeoKeywordDto } from './add-seo-keyword.dto';
import { BulkSeoKeywordsDto } from './bulk-seo-keywords.dto';
import { UpdateSeoKeywordDto } from './update-seo-keyword.dto';

/** Свойства тела, которые валидация отбила. */
async function failed<T extends object>(cls: new () => T, body: object): Promise<string[]> {
  return (await validate(plainToInstance(cls, body))).map((e) => e.property);
}

/**
 * Тела ручек ядра (хвост F09-1, ревью круга 5: DTO без юнит-спек): пределы `SEO_CORE_LIMITS`
 * на границе и за ней, раздел из перечисления, фраза с буквой или цифрой, `ids` — от 1 до 500
 * разных UUID. e2e держит те же отказы на HTTP; здесь — каждое поле отдельно.
 */
describe('SEO core DTOs (F09-1)', () => {
  describe('UpdateSeoKeywordDto', () => {
    it('takes a section with the limits at the edge', async () => {
      expect(
        await failed(UpdateSeoKeywordDto, {
          target: 'world_entity',
          entityKey: 'k'.repeat(SEO_CORE_LIMITS.entityKey),
          excludeReason: 'r'.repeat(SEO_CORE_LIMITS.excludeReason),
        }),
      ).toEqual([]);
      expect(await failed(UpdateSeoKeywordDto, { target: 'summary' })).toEqual([]);
    });

    it.each([
      ['an unknown section', { target: 'nowhere' }, 'target'],
      ['no section', {}, 'target'],
      [
        'an entity key over the limit',
        { target: 'world_entity', entityKey: 'k'.repeat(SEO_CORE_LIMITS.entityKey + 1) },
        'entityKey',
      ],
      [
        'a reason over the limit',
        { target: 'excluded', excludeReason: 'r'.repeat(SEO_CORE_LIMITS.excludeReason + 1) },
        'excludeReason',
      ],
      ['a non-string key', { target: 'world_entity', entityKey: 7 }, 'entityKey'],
    ])('refuses %s', async (_, body, property) => {
      expect(await failed(UpdateSeoKeywordDto, body)).toEqual([property]);
    });
  });

  describe('AddSeoKeywordDto', () => {
    it('takes a phrase of exactly the limit', async () => {
      expect(
        await failed(AddSeoKeywordDto, {
          phrase: `a${'b'.repeat(SEO_CORE_LIMITS.phrase - 1)}`,
          target: 'main_faq',
        }),
      ).toEqual([]);
    });

    it.each([
      ['a phrase over the limit', 'a'.repeat(SEO_CORE_LIMITS.phrase + 1)],
      ['a phrase without a letter or a digit', '?!'],
      ['no phrase', undefined],
    ])('refuses %s', async (_, phrase) => {
      expect(await failed(AddSeoKeywordDto, { phrase, target: 'main_faq' })).toEqual(['phrase']);
    });

    it('checks the placement fields of the shared body too', async () => {
      expect(await failed(AddSeoKeywordDto, { phrase: 'oblomov', target: 'nowhere' })).toEqual([
        'target',
      ]);
    });
  });

  describe('BulkSeoKeywordsDto', () => {
    const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
    const same = randomUUID();

    it('takes from one to the limit of distinct UUIDs', async () => {
      expect(await failed(BulkSeoKeywordsDto, { ids: ids(1), target: 'summary' })).toEqual([]);
      expect(
        await failed(BulkSeoKeywordsDto, { ids: ids(SEO_CORE_LIMITS.bulkIds), target: 'summary' }),
      ).toEqual([]);
    });

    it.each([
      ['an empty list', []],
      ['a list over the limit', ids(SEO_CORE_LIMITS.bulkIds + 1)],
      ['a repeated id', [same, same]],
      ['a non-UUID', ['not-a-uuid']],
      ['not a list', same],
    ])('refuses %s', async (_, value) => {
      expect(await failed(BulkSeoKeywordsDto, { ids: value, target: 'summary' })).toEqual(['ids']);
    });
  });
});
