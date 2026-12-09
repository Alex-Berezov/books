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
 * в том же job'е раньше запуска, а кэш `main` - первое, что находят `restore-keys`
 * выката: тег видит только кэш `main`, и любой ключ выше отдал бы кэш старее.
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

const keyOf = (step: Step | undefined): string | undefined =>
  step?.body.map((l) => /^\s*key:\s*(.+)$/.exec(l)?.[1]?.trim()).find(Boolean);

describe('LEGACY-516: Jest transform cache wiring', () => {
  it('no workflow keeps the old path that never existed on the runner', () => {
    expect(CI.join('\n')).not.toMatch(/jest_rs/);
    expect(DEPLOY.join('\n')).not.toMatch(/jest_rs/);
  });

  it.each([
    ['ci.yml', CI, 2],
    ['deploy.yml', DEPLOY, 2],
  ] as const)('%s: every cache step stores the directory Jest writes to', (_n, lines, count) => {
    const cache = stepsNamed(lines, 'Cache Jest transform');
    expect(cache).toHaveLength(count);
    for (const step of cache) expect(step.body).toContainEqual(`          path: ${DIR}`);
  });

  it.each([
    ['ci.yml', CI, 1],
    ['deploy.yml', DEPLOY, 2],
  ] as const)('%s: every Jest call carries the directory', (_n, lines, count) => {
    const calls = jestCalls(lines);
    expect(calls).toHaveLength(count);
    for (const i of calls) expect(lines[i].split(/\s+/)).toContain(FLAG);
  });

  it.each([
    ['ci.yml', CI, 'Run portable CI script'],
    ['deploy.yml', DEPLOY, ''],
  ] as const)('%s: a cache step precedes every Jest run in the same job', (_n, lines, extra) => {
    const cacheStarts = stepsNamed(lines, 'Cache Jest transform').map((s) => s.start);
    const runs = [
      ...jestCalls(lines),
      ...(extra ? stepsNamed(lines, extra).map((s) => s.start) : []),
    ];
    expect(runs.length).toBeGreaterThan(0);
    for (const run of runs) {
      const job = jobStartOf(lines, run);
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

  it.each([
    ['ci.yml', CI],
    ['deploy.yml', DEPLOY],
  ] as const)('%s: every restore key is bound to the lockfile hash', (_n, lines) => {
    // Решение арбитра 09.12.2026 `T202`: ключ без хэша переносил кэш через смену
    // `yarn.lock`, а Jest старое не чистит - кэш рос бы без предела.
    for (const step of stepsNamed(lines, 'Cache Jest transform')) {
      const keys = restoreKeys(step);
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.filter((k) => !k.includes('hashFiles('))).toEqual([]);
    }
  });

  it('the first restore key of each deploy cache finds the cache main saves', () => {
    const [ciUnit, ciE2e] = stepsNamed(CI, 'Cache Jest transform');
    const [deployUnit, deployE2e] = stepsNamed(DEPLOY, 'Cache Jest transform');
    const unitKey = keyOf(ciUnit);
    const e2eKey = keyOf(ciE2e);
    expect(unitKey).toMatch(/-ci-\$\{\{ github\.sha \}\}$/);
    expect(e2eKey).toBeDefined();

    // Первым, а не просто «где-то в списке»: `restore-keys` берут первое совпадение,
    // и ключ выше отдал бы кэш старее того, что `main` сохраняет на каждом push.
    const [unitFirst] = restoreKeys(deployUnit);
    const [e2eFirst] = restoreKeys(deployE2e);
    expect(unitKey!.startsWith(unitFirst)).toBe(true);
    expect(e2eKey!.startsWith(e2eFirst)).toBe(true);
  });
});
