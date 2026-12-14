import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Сторож LEGACY-516: кэш транспиляции Jest в конвейере.
 *
 * Шаг «Cache Jest transform» хранил `/tmp/jest_rs`, а на раннере такого каталога
 * не было («Path(s) specified in the action for caching do(es) not exist»): кэш
 * не сохранялся ни разу, и юниты выката шли 14-31 минуту (тогда лимит job'а был 30).
 * Почему каталога не было, не проверено (гипотеза - uid раннера); каталог теперь
 * задан явно, и сторож держит то, чего не видит ни одна другая проверка:
 * каждый запуск Jest в конвейере получает этот каталог, шаг кэша с ним стоит
 * в том же job'е раньше запуска. С `T207` (14.12.2026) выкат по тегу Jest не гоняет
 * вовсе, и сторож держит это: прежняя связка «первый `restore-keys` выката = кэш `main`»
 * снята вместе с job'ами `test` и `e2e` в `deploy.yml`.
 */

const ROOT = resolve(__dirname, '..', '..');
const read = (...p: string[]): string[] =>
  readFileSync(join(ROOT, ...p), 'utf8')
    .replace(/\r\n/g, '\n')
    .split('\n');

const DIR = '/tmp/jest_cache';
const FLAG = `--cacheDirectory=${DIR}`;
const CI = read('.github', 'workflows', 'ci.yml');
const DEPLOY = read('.github', 'workflows', 'deploy.yml');
const CI_SH = read('scripts', 'ci.sh');

const indentOf = (line: string): number => /^\s*/.exec(line)![0].length;
const isCode = (line: string): boolean => line.trim() !== '' && !/^\s*#/.test(line);

interface Step {
  /** Номер строки `- name:` в файле. */
  start: number;
  /** Строки тела шага без пустых и комментариев. */
  body: string[];
}

/** Все шаги, в имени которых есть `name`, с номером строки начала. */
const stepsNamed = (lines: string[], name: string): Step[] =>
  lines.flatMap((line, start) => {
    if (!/^\s*- name:/.test(line) || !line.includes(name)) return [];
    const indent = indentOf(line);
    const body: string[] = [];
    for (let i = start + 1; i < lines.length; i += 1) {
      if (!isCode(lines[i])) continue;
      if (indentOf(lines[i]) <= indent) break;
      body.push(lines[i]);
    }
    return [{ start, body }];
  });

/** Номер строки, где начинается job, в котором стоит строка `at`. */
const jobStartOf = (lines: string[], at: number): number => {
  for (let i = at; i >= 0; i -= 1) if (/^ {2}[\w-]+:\s*$/.test(lines[i])) return i;
  return -1;
};

/** Строки кода (в том числе внутри `run: |`), которые запускают Jest. */
const jestCalls = (lines: string[]): number[] =>
  lines.flatMap((line, i) =>
    isCode(line) && /\byarn (run )?(test|jest)\b|(npx |\.bin\/)jest\b|\bjest --/.test(line)
      ? [i]
      : [],
  );

const restoreKeys = (step: Step): string[] => {
  const at = step.body.findIndex((l) => /restore-keys:\s*\|/.test(l));
  if (at < 0) return [];
  const indent = indentOf(step.body[at]);
  const keys: string[] = [];
  for (const l of step.body.slice(at + 1)) {
    if (indentOf(l) <= indent) break;
    keys.push(l.trim());
  }
  return keys;
};

describe('LEGACY-516: Jest transform cache wiring', () => {
  it('no workflow keeps the old path that never existed on the runner', () => {
    expect(CI.join('\n')).not.toMatch(/jest_rs/);
    expect(DEPLOY.join('\n')).not.toMatch(/jest_rs/);
  });

  // `T207` (слово владельца 14.12.2026): выкат по тегу тестов не гоняет - их прогон по тому
  // же SHA в `ci.yml` требует `ci_gate`. Вернувшийся сюда Jest - это повторный прогон
  // без кэша этого сторожа, поэтому `deploy.yml` держится пустым, а не «с кэшем».
  it('deploy.yml runs no Jest and keeps no Jest cache', () => {
    expect(jestCalls(DEPLOY)).toEqual([]);
    expect(stepsNamed(DEPLOY, 'Cache Jest transform')).toEqual([]);
  });

  it('ci.yml: every cache step stores the directory Jest writes to', () => {
    const cache = stepsNamed(CI, 'Cache Jest transform');
    expect(cache).toHaveLength(2);
    for (const step of cache) expect(step.body).toContainEqual(`          path: ${DIR}`);
  });

  it('ci.yml: every Jest call carries the directory', () => {
    const calls = jestCalls(CI);
    expect(calls).toHaveLength(1);
    for (const i of calls) expect(CI[i].split(/\s+/)).toContain(FLAG);
  });

  it('ci.yml: a cache step precedes every Jest run in the same job', () => {
    const cacheStarts = stepsNamed(CI, 'Cache Jest transform').map((s) => s.start);
    const runs = [
      ...jestCalls(CI),
      ...stepsNamed(CI, 'Run portable CI script').map((s) => s.start),
    ];
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) {
      const job = jobStartOf(CI, run);
      expect(cacheStarts.some((c) => c > job && c < run)).toBe(true);
    }
  });

  it('unit tests in ci.yml get the directory through the step that runs scripts/ci.sh', () => {
    const [step] = stepsNamed(CI, 'Run portable CI script');
    expect(step.body.some((l) => /\byarn ci\b/.test(l))).toBe(true);
    expect(step.body.map((l) => l.trim())).toContain(`JEST_CACHE_DIR: ${DIR}`);

    const passthrough = '${JEST_CACHE_DIR:+--cacheDirectory="$JEST_CACHE_DIR"}';
    const shJest = CI_SH.filter((l) => isCode(l) && /\byarn test/.test(l)).map((l) => l.trim());
    expect(shJest).toEqual([`yarn test:cov ${passthrough}`, `yarn test:e2e:serial ${passthrough}`]);
  });

  it('ci.yml: every restore key is bound to the lockfile hash', () => {
    // Решение арбитра 09.12.2026 `T202`: ключ без хэша переносил кэш через смену
    // `yarn.lock`, а Jest старое не чистит - кэш рос бы без предела.
    for (const step of stepsNamed(CI, 'Cache Jest transform')) {
      const keys = restoreKeys(step);
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.filter((k) => !k.includes('hashFiles('))).toEqual([]);
    }
  });
});
