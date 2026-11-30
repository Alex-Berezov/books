import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

/**
 * F09-1 (круг 4, правило X01): миграция SEO-ядра повторяется без ошибки. Prisma не оборачивает
 * файл в транзакцию: выкат, оборванный на внешнем ключе, оставит типы и таблицы, и повторный
 * `migrate deploy` упал бы на `42710 already exists` — чинить пришлось бы `migrate resolve`
 * руками на боевой базе. База воркера уже размечена всеми миграциями: второй прогон того же
 * файла обязан пройти и ничего не поменять.
 */
describe('F09-1 seo core migration (e2e)', () => {
  const sql = readFileSync(
    join(__dirname, '../prisma/migrations/20261130105516_f09_seo_core/migration.sql'),
    'utf-8',
  );

  it('re-applies on a migrated database without an error', async () => {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      // Повтор не по идемпотентному файлу бросает здесь же (42710) — тест падает с кодом ошибки.
      await client.query(sql);
      const { rows } = await client.query<{ count: string }>(
        `SELECT count(*) FROM pg_constraint WHERE conname LIKE 'Seo%_fkey'`,
      );
      expect(rows[0].count).toBe('3');
    } finally {
      await client.end();
    }
  });
});
