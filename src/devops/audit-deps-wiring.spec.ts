import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Сторож LEGACY-450: аудит зависимостей стоит на пути выката и может покраснеть.
 *
 * Шаг стоит в `scripts/ci.sh` (его зовёт `ci.yml`) **и** отдельным job'ом `audit`
 * в `deploy.yml`. С `T207` (14.12.2026) выкат по тегу других проверок не повторяет — он
 * требует зелёный прогон `ci.yml` по тому же SHA, — но аудит зависит не от коммита,
 * а от даты (живые советы, `expires` в allowlist), и прогон в день слияния не равен
 * прогону в день тега (решение арбитра `T207 | LEGACY-450`). Шаг, пропавший с одного
 * из путей, отсутствует там молча (LEGACY-078, LEGACY-207, LEGACY-209).
 *
 * Форма строки allowlist здесь не повторяется: её описывает одно место —
 * `entryError` в `scripts/audit-deps.mjs`, спека зовёт его через `--check-allowlist` (L-017).
 * Self-test тоже гоняется отсюда: сам конвейер может перестать его звать, а пустой набор
 * кейсов отвечает «ok» (L-017, LEGACY-045).
 *
 * YAML разбирается вручную по той же причине, что и в `ci-e2e-wiring.spec.ts`:
 * `yaml` и `js-yaml` не объявлены в `package.json`.
 */

const ROOT = resolve(__dirname, '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'audit-deps.mjs');
const SELF_TEST_CASES = 20;

const linesOf = (...parts: string[]): string[] =>
  readFileSync(join(ROOT, ...parts), 'utf8').split(/\r?\n/);
const isMeaningful = (line: string): boolean => line.trim() !== '' && !/^\s*#/.test(line);
const runScript = (...args: string[]) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });

const advisoryRow = (id: string, severity: string): string =>
  JSON.stringify({
    type: 'auditAdvisory',
    data: { advisory: { github_advisory_id: id, severity, module_name: 'pkg' } },
  });
const SUMMARY = JSON.stringify({ type: 'auditSummary', data: {} });

describe('аудит зависимостей в конвейерах (LEGACY-450)', () => {
  it('scripts/ci.sh: self-test, затем аудит — отдельными строками верхнего уровня, без смягчений', () => {
    const lines = linesOf('scripts', 'ci.sh').filter(isMeaningful);
    const selfTest = lines.indexOf('yarn audit:deps:self-test');
    const audit = lines.indexOf('yarn audit:deps');
    expect(selfTest).toBeGreaterThanOrEqual(0);
    expect(audit).toBe(selfTest + 1);
    // Скрипт под `set -e`: вызов на верхнем уровне, а не внутри `if`, функции или после `exit`.
    expect(lines.slice(0, audit).some((line) => /^exit\b/.test(line))).toBe(false);
    // Без `set -e` код 1 от аудита не роняет `ci.sh`, и шаг становится формальным.
    expect(lines.slice(0, selfTest).some((line) => /^set -[a-z]*e/.test(line))).toBe(true);
  });

  it('deploy.yml: job audit на день выката, без условий и смягчений, выкат его ждёт (T207)', () => {
    const lines = linesOf('.github', 'workflows', 'deploy.yml');
    const start = lines.findIndex((line) => line === '  audit:');
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => /^ {0,2}\S/.test(line) && !/^\s*#/.test(line));
    const job = (end === -1 ? rest : rest.slice(0, end)).filter(isMeaningful);
    // `if:` и `continue-on-error` — на любом уровне: галка `skip_tests` этот job не снимает.
    expect(job.filter((line) => /^\s+(if|continue-on-error):/.test(line))).toEqual([]);
    const at = job.findIndex((line) => /^\s*- name: .*Dependency Audit/.test(line));
    expect(at).toBeGreaterThanOrEqual(0);
    const next = job.findIndex((line, i) => i > at && /^\s*- name:/.test(line));
    expect(job.slice(at + 1, next === -1 ? undefined : next).map((line) => line.trim())).toEqual([
      'run: |',
      'yarn audit:deps:self-test',
      'yarn audit:deps',
    ]);
    // Что в job'е только аудит и что выкат его ждёт и требует успеха, держит одним местом
    // `deploy-trigger.spec.ts`, описание «тег без зелёного CI».
  });

  it('скрипты объявлены в package.json', () => {
    const scripts = (
      JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    expect(scripts['audit:deps']).toBe('node scripts/audit-deps.mjs');
    expect(scripts['audit:deps:self-test']).toBe('node scripts/audit-deps.mjs --self-test');
  });

  it('LEGACY-449: axios снят, xlsx (патча нет) — не в рабочих зависимостях', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.dependencies.axios).toBeUndefined();
    expect(pkg.devDependencies.axios).toBeUndefined();
    expect(pkg.dependencies.xlsx).toBeUndefined();
  });

  describe('сам шаг на подложенном выводе yarn audit', () => {
    let dir: string;
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'audit-deps-'));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const runOn = (name: string, output: string) => {
      const file = join(dir, name);
      writeFileSync(file, output);
      return runScript('--audit-output', file);
    };

    it('чистый аудит — пропуск', () => {
      const run = runOn('clean.jsonl', [advisoryRow('GHSA-mod', 'moderate'), SUMMARY].join('\n'));
      expect(run.status).toBe(0);
      expect(run.stdout).toMatch(/ok: high\/critical в рабочих зависимостях — 0/);
    });

    it('совет high вне allowlist — отказ с его id', () => {
      const run = runOn('high.jsonl', [advisoryRow('GHSA-test-high', 'high'), SUMMARY].join('\n'));
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/GHSA-test-high \(high, pkg\): нет в allowlist/);
    });

    it('вывод без итога (сбой реестра) — отказ, а не «чисто»', () => {
      const run = runOn('broken.jsonl', 'error An unexpected error occurred: "ETIMEDOUT".');
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/аудит не дошёл до итога/);
    });
  });

  it('self-test проходит и не потерял кейсы', () => {
    const run = runScript('--self-test');
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const count = Number(/self-test ok \((\d+) проверок\)/.exec(run.stdout)?.[1]);
    expect(count).toBeGreaterThanOrEqual(SELF_TEST_CASES);
  });

  it('строки allowlist по форме принимает сам скрипт', () => {
    const run = runScript('--check-allowlist');
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });
});
