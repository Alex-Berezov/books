import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Сторож LEGACY-123: третий проход `drift-check` и его вызов из обоих путей конвейера.
 *
 * Шесть запросов на сыром SQL держат имена таблиц и колонок строками внутри шаблона.
 * `tsc` внутрь шаблона не смотрит, `prisma generate` типизирует делегатов, а не сырой SQL,
 * поэтому переименование колонки рукописной миграцией проходит все шаги конвейера зелёными
 * и падает уже в рантайме на публичном маршруте. С 19.08.2026 идентификаторы этих шаблонов
 * сверяет со `schema.prisma` третий проход `scripts/drift-check.mjs`.
 *
 * Почему сторожа два. Правильность самого прохода закрывает `--self-test`: подложенный
 * дефект обязан краснеть, чистая фикстура — нет. Но self-test живёт внутри той же команды,
 * которую конвейер может перестать звать, и тогда он зелен ровно потому, что не выполняется.
 * Эта спека стережёт другое: что команда вызывается из `scripts/ci.sh`, что вызов не смягчён
 * и не убран под условие, и что за именем скрипта в `package.json` стоит настоящий файл. Выкат
 * по тегу `v*`, где `ci.yml` не запускается, с `T207` (14.12.2026, слово владельца) команду не
 * повторяет, а требует зелёный прогон `ci.yml` по тому же SHA: это и отсутствие дублей в
 * `deploy.yml` держит `deploy-trigger.spec.ts`, описание «тег без зелёного CI».
 *
 * Ни `scripts/**`, ни `.github/workflows/**`, ни `package.json` не читают ни `tsc`, ни `eslint`
 * (тот ходит по `{src,test}/**\/*.ts`), ни один шаг конвейера, кроме спек этого каталога.
 */

const ROOT = resolve(__dirname, '..', '..');
const CI_SH = readFileSync(join(ROOT, 'scripts', 'ci.sh'), 'utf8');
const DRIFT_CHECK = readFileSync(join(ROOT, 'scripts', 'drift-check.mjs'), 'utf8');
const PACKAGE_JSON = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

const lines = (text: string): string[] => text.split(/\r?\n/);

/** Строки файла без комментариев и пустых: в этих файлах комментарий на каждой второй строке. */
const commands = (text: string): string[] =>
  lines(text)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

/** Тело функции по её объявлению — от `function <имя>(` до строки `}` того же отступа. */
const functionBody = (source: string, name: string): string => {
  const all = lines(source);
  const start = all.findIndex((line) => line.startsWith(`function ${name}(`));
  expect(start).toBeGreaterThan(-1);
  const end = all.findIndex((line, i) => i > start && line === '}');
  expect(end).toBeGreaterThan(start);
  return all.slice(start, end + 1).join('\n');
};

describe('drift-check вызывается конвейером', () => {
  it('scripts/ci.sh зовёт self-test до самой проверки, и обе команды на верхнем уровне', () => {
    // Сравнение по СЫРЫМ строкам, а не по обрезанным: обёртка вида
    // `if [[ "${RUN_DRIFT:-0}" == "1" ]]; then … fi` не меняет ни одного слова, только отступ,
    // и на обрезанных строках сторож остался бы зелёным при выключенной проверке.
    const raw = lines(CI_SH);
    const selfTest = raw.indexOf('yarn drift-check:self-test');
    const check = raw.indexOf('yarn drift-check');

    expect(selfTest).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(-1);
    // Порядок из записи: негодная проверка приучает игнорировать вывод (LEGACY-045),
    // поэтому сначала доказательство, что проверка умеет краснеть, и только потом она сама.
    expect(selfTest).toBeLessThan(check);
  });

  it('за именем скрипта стоит настоящий файл', () => {
    // `"drift-check": "true"` оставляет оба пути конвейера и все утверждения выше зелёными,
    // а проверок не выполняет вовсе. Так же закреплён и соседний `check-migration-compat`.
    expect(PACKAGE_JSON.scripts['drift-check']).toBe('node scripts/drift-check.mjs');
    expect(PACKAGE_JSON.scripts['drift-check:self-test']).toBe(
      'node scripts/drift-check.mjs --self-test',
    );
  });

  it('ни один вызов не смягчён', () => {
    for (const line of commands(CI_SH)) {
      if (!line.includes('drift-check')) continue;
      // Любое `||`, а не только хвост с `true`: `|| :` и `|| echo …` глушат код возврата так же.
      expect(line).not.toContain('||');
      expect(line).not.toContain('--allow-unparsed');
    }
    // `set +e` снимает `set -euo pipefail` для всего, что идёт после него, — то же смягчение,
    // только на расстоянии от самой команды.
    expect(CI_SH).toContain('set -euo pipefail');
    expect(CI_SH).not.toContain('set +e');
    // Шаг `ci.yml` целиком (`continue-on-error`, `if:` у шага и у job'а) сверяет
    // `deploy-trigger.spec.ts` (`expectCiYmlRunsCiSh`).
  });
});

describe('третий проход подключён, а не просто написан', () => {
  it('checkRepo зовёт проверку сырого SQL', () => {
    expect(functionBody(DRIFT_CHECK, 'checkRepo')).toContain('checkRawSql(repo, schema)');
  });

  it('проверка сырого SQL читает все каталоги с кодом, а не один файл', () => {
    const body = functionBody(DRIFT_CHECK, 'checkRawSql');
    expect(body).toContain('SOURCE_ROOTS.flatMap((root) => listSourceFiles(join(repo, root)))');
    // `prisma/scripts/**` держит обслуживающие скрипты с настоящим сырым SQL, `libs/**` —
    // источник, который eslint уже считает своим: то же переименование ломает и их.
    const roots = /const SOURCE_ROOTS = \[([^\]]*)\]/.exec(DRIFT_CHECK);
    expect(roots).not.toBeNull();
    for (const root of ["'src'", "'prisma'", "'libs'"]) {
      expect(roots![1]).toContain(root);
    }
  });

  it('находки прохода делают прогон красным', () => {
    const body = functionBody(DRIFT_CHECK, 'checkRawSql');
    // Без обеих строк отчёт печатается, а код возврата остаётся нулевым: конвейер
    // проходит мимо найденного расхождения, и вывод читает только тот, кто его искал.
    expect(body).toContain("problems.push('raw SQL identifiers')");
    expect(body).toContain("problems.push('unresolved raw SQL')");
    // Нулевое покрытие — тоже отказ: прочитать ноль шаблонов и отрапортовать согласие значит
    // вернуться к состоянию до LEGACY-123, но уже с отметкой «сверено».
    expect(body).toContain('templates === 0');
  });

  it('self-test стережёт обе половины прохода', () => {
    // Случаи с ожиданием `[]` в счёт не идут: зелёная фикстура не докажет, что проверка
    // умеет краснеть. Нужны оба класса находок — иначе половина прохода не проверена ничем.
    expect(DRIFT_CHECK).toContain("expect: ['raw SQL identifiers']");
    expect(DRIFT_CHECK).toContain("expect: ['unresolved raw SQL']");
  });
});
