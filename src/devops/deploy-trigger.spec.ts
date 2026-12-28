import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  lstatSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Сторож окна выката (`LEGACY-241`).
 *
 * Выкат — это `prisma migrate deploy` плюс пересоздание контейнера
 * (`scripts/deploy_production.sh`), то есть минуты, в которые админка и API не
 * отвечают. До 17.08.2026 `deploy.yml` срабатывал ещё и на `push: branches: [main]`,
 * поэтому окно открывалось на каждое слияние, в произвольный момент и молча —
 * в том числе посреди публикации контента. Решением владельца триггер оставлен
 * только на тег `v*` и ручной запуск, а границы окна объявляются в Telegram.
 *
 * Спека нужна потому, что `.github/workflows/**` и `scripts/*.sh` не разбирает ни
 * `tsc`, ни `eslint`, ни `jest`: возврат `branches: [main]`, пропавший шаг объявления
 * или закомментированный вызов отправителя не покраснеют нигде и обнаружатся тем, что
 * человек за админкой опять увидел отказ без предупреждения.
 *
 * 🔴 Закрепляется не «шаг с таким именем есть», а «шаг делает то, что обещает». Первая
 * версия этой спеки проверяла имена, порядок, `if:` и `env:` — и мутация, заменившая
 * тело шага на `echo`, проходила зелёной: окно переставало объявляться при девяти
 * зелёных тестах и шапке `deploy.yml`, объявляющей спеку сторожем. Поэтому ниже
 * проверяется тело `run:`, а тексты скриптов читаются **без комментариев**: литерал
 * `parse_mode=HTML` есть в шапке `notify_telegram.sh`, и сверка по сырому тексту
 * пропускала его пропажу из кода.
 *
 * YAML и shell разбираются вручную по той же причине, что и в `deploy-smoke.spec.ts`:
 * ни `yaml`, ни `js-yaml` не объявлены в `package.json`.
 */

const ROOT = resolve(__dirname, '..', '..');
const WORKFLOWS_DIR = join(ROOT, '.github', 'workflows');
const DEPLOY = readFileSync(join(WORKFLOWS_DIR, 'deploy.yml'), 'utf8');
const LINES = DEPLOY.split(/\r?\n/);

const NOTIFIER_PATH = 'scripts/notify_telegram.sh';
const NOTIFIER_RAW = readFileSync(join(ROOT, 'scripts', 'notify_telegram.sh'), 'utf8');
const CI_SH_RAW = readFileSync(join(ROOT, 'scripts', 'ci.sh'), 'utf8');

const isComment = (line: string): boolean => /^\s*#/.test(line);

/**
 * Текст без строк-комментариев. Применяется и к YAML, и к shell: в обоих
 * комментарий начинается с `#`, и в обоих он повторяет проверяемые литералы.
 */
const stripComments = (text: string): string =>
  text
    .split(/\r?\n/)
    .filter((line) => !isComment(line))
    .join('\n');

const NOTIFIER = stripComments(NOTIFIER_RAW);
const CI_SH = stripComments(CI_SH_RAW);
/**
 * `deploy.yml` без комментариев. Нужен там, где проверка идёт по вхождению подстроки:
 * шапка файла упоминает и `docker/build-push-action`, и `branches: [main]`, и сверка
 * по сырому тексту проходила бы на одном комментарии (найдено ревью 17.08.2026).
 */
const DEPLOY_CODE = stripComments(DEPLOY);
const CI_YML_RAW = readFileSync(join(WORKFLOWS_DIR, 'ci.yml'), 'utf8');
const CI_YML = stripComments(CI_YML_RAW);
const CI_LINES = CI_YML_RAW.split(/\r?\n/);
const DOCKERFILE = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');

/** Помощники бросают, а не зовут `expect`: падение на сборе набора скрыло бы имя кейса. */
const orFail = <T>(value: T | undefined, message: string): T => {
  if (value === undefined) throw new Error(message);
  return value;
};

/**
 * Тело блока верхнего уровня (`on:`, `jobs:`, `concurrency:`) — до следующей строки
 * нулевого отступа. Файл передаётся строками: те же блоки разбираются и в `ci.yml`
 * (`LEGACY-240`, `LEGACY-248`), а второй копии разбора здесь быть не должно.
 */
const topLevelBlockOf = (lines: string[], file: string, key: string): string[] => {
  const start = lines.findIndex((line) => new RegExp(`^${key}:\\s*$`).test(line));
  if (start === -1) throw new Error(`в ${file} нет блока верхнего уровня \`${key}:\``);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\S/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).filter((line) => !isComment(line));
};

const topLevelBlock = (key: string): string[] => topLevelBlockOf(LINES, 'deploy.yml', key);

/** Тело job'а первого уровня вложенности, без комментариев. */
const jobBodyOf = (lines: string[], file: string, job: string): string[] => {
  const jobs = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobs === -1) throw new Error(`в ${file} нет блока \`jobs:\``);
  const start = lines.findIndex(
    (line, i) => i > jobs && new RegExp(`^ {2}${job}:\\s*$`).test(line),
  );
  if (start === -1) throw new Error(`в ${file} нет job'а \`${job}\``);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {0,2}\S/.test(line) && !isComment(line));
  return (end === -1 ? rest : rest.slice(0, end)).filter((line) => !isComment(line));
};

const jobBody = (job: string): string[] => jobBodyOf(LINES, 'deploy.yml', job);

/**
 * Значение ключа блока `concurrency:` как записано, без окружающих кавычек YAML.
 *
 * 🔴 Ровно одно вхождение, а не первое совпадение: две строки `cancel-in-progress:`
 * подряд — `false`, затем `true` — прошли бы `find` зелёными, а какая из них доедет до
 * боевого прогона, зависит от снисходительности парсера GitHub.
 *
 * Помощник общий на оба файла: требования к `deploy.yml` (`LEGACY-245`) и к `ci.yml`
 * (`LEGACY-240`) противоположны по смыслу, но разбираются одинаково, и второй копии
 * разбора здесь быть не должно — правка формата иначе нужна в двух местах.
 */
const concurrencyValue = (lines: string[], file: string, key: string): string => {
  const found = topLevelBlockOf(lines, file, 'concurrency').filter((line) =>
    new RegExp(`^ {2}${key}:`).test(line),
  );
  expect([file, key, found.length]).toEqual([file, key, 1]);
  return found[0]
    .replace(new RegExp(`^ {2}${key}:\\s*`), '')
    .trim()
    .replace(/^(['"])([\s\S]*)\1$/, '$2')
    .trim();
};

interface Step {
  name: string;
  lines: string[];
}

/** Шаги job'а по порядку. Имя берётся точным, а не по вхождению подстроки. */
const steps = (body: string[]): Step[] => {
  const out: Step[] = [];
  let current: Step | null = null;
  for (const line of body) {
    const named = /^ {6}- name:\s*(.+?)\s*$/.exec(line);
    if (named) {
      current = { name: named[1], lines: [line] };
      out.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  return out;
};

const step = (job: string, name: string): Step =>
  orFail(
    steps(jobBody(job)).find((s) => s.name === name),
    `в job \`${job}\` нет шага \`${name}\``,
  );

const indexOfStep = (job: string, name: string): number => {
  const at = steps(jobBody(job)).findIndex((s) => s.name === name);
  if (at === -1) throw new Error(`в job \`${job}\` нет шага \`${name}\``);
  return at;
};

/**
 * Тело `run:` шага, уже без shell-комментариев (их снял `jobBody`). Именно поэтому
 * закомментированный вызов отправителя проверку не проходит.
 */
const runBody = (s: Step): string => {
  const at = s.lines.findIndex((line) => /^ {8}run:\s*\|?\s*$/.test(line));
  if (at === -1) return '';
  return s.lines.slice(at + 1).join('\n');
};

/** Условие `if:` шага, как записано; пустая строка, если условия нет. */
const stepCondition = (s: Step): string => {
  const line = s.lines.find((l) => /^ {8}if:/.test(l));
  return line === undefined ? '' : line.replace(/^\s*if:\s*/, '');
};

/**
 * `T207` (слово владельца 14.12.2026): проверки кода на пути выката — это `scripts/ci.sh`
 * в `ci.yml`, а `deploy.yml` ждёт его зелёный прогон по тому же SHA. Здесь держится
 * сторона `ci.yml`: шаг зовёт `yarn ci` без `if:` и `continue-on-error`, и у самого job'а
 * `build` условия нет — `if:` на job'е даёт `skipped`, а прогон при этом `success`, и гейт
 * его засчитал бы. Сторону выката (`ci_gate` в `needs` и `if:` выката) держит описание
 * «тег без зелёного CI до сервера не доходит» ниже, одним местом.
 */
const expectCiYmlRunsCiSh = (): void => {
  const build = jobBodyOf(CI_LINES, 'ci.yml', 'build');
  const run = orFail(
    steps(build).find((s) => s.name === 'Run portable CI script'),
    'в job `build` файла ci.yml нет шага `Run portable CI script`',
  );
  expect(
    runBody(run)
      .split('\n')
      .map((l) => l.trim()),
  ).toContain('yarn ci');
  expect(run.lines.some((l) => /^\s*(if|continue-on-error):/.test(l))).toBe(false);
  expect(build.filter((l) => /^ {4}(if|continue-on-error):/.test(l))).toEqual([]);
};

const OPENED = '📢 Deploy Window Opened';
const CLOSED = '📢 Deploy Window Closed';
const FAILED = '🚨 Notify Failure';
const CANCELLED = '🚨 Notify Cancelled';

/** Все шаги, которые обязаны говорить в канал, и job, где каждый живёт. */
const TELEGRAM_STEPS: Array<[string, string]> = [
  ['deploy', OPENED],
  ['deploy', CLOSED],
  ['notify', FAILED],
  ['notify', CANCELLED],
];

describe('LEGACY-241: окно выката объявляется, закрывается и не открывается само', () => {
  describe('триггер', () => {
    // Равенством по ключам, а не `toContain`: `branches-ignore` или `branches: ['**']`
    // вернули бы автоматический выкат, оставив слово `tags` на месте.
    it('выкат идёт только по тегу v* — push в main прод не катит', () => {
      const on = topLevelBlock('on');
      const start = on.findIndex((line) => /^ {2}push:\s*$/.test(line));
      expect(start).toBeGreaterThan(-1);
      // Граница блока — следующий ключ того же уровня (`workflow_dispatch:`),
      // иначе в выборку попадают его `inputs:`, и проверка проходит впустую.
      const rest = on.slice(start + 1);
      const end = rest.findIndex((line) => /^ {0,2}\S/.test(line));
      const push = end === -1 ? rest : rest.slice(0, end);

      const keys = push.filter((line) => /^ {4}[A-Za-z-]+:/.test(line)).map((line) => line.trim());
      expect(keys).toEqual(['tags:']);
      expect(push.some((line) => /^ {6}- 'v\*'/.test(line))).toBe(true);
    });

    // Ручной запуск остаётся — это и есть аварийный путь взамен снятого push.
    it('ручной запуск сохранён', () => {
      expect(topLevelBlock('on').some((line) => /^ {2}workflow_dispatch:/.test(line))).toBe(true);
    });
  });

  // 🔴 Со снятием триггера с пути слияния ушла не только выкатка, но и job `build`:
  // сборка образа жила только в `deploy.yml`. Без встречного job'а `image` в `ci.yml`
  // поломка `Dockerfile` впервые краснела бы на теге — в момент релиза.
  describe('сборка образа осталась на пути слияния', () => {
    // Сборка живёт в `ci.yml` отдельным job'ом, а не шагом `scripts/ci.sh`: скрипт зовут
    // ещё и локально перед сдачей, а холодный `docker build` тянет полный `yarn install`
    // из сети. В job'е доступен кэш слоёв `type=gha`, которого у голого `docker build` нет.
    it('ci.yml собирает образ на пути слияния', () => {
      expect(CI_YML).toContain('docker/build-push-action');
      expect(CI_YML).toMatch(/^\s*target:\s*runner\s*$/m);
      expect(CI_YML).toMatch(/^\s*push:\s*false\s*$/m);
    });

    // 🔴 Публикация из обычного прогона CI запрещена в любой форме: `--push`,
    // `docker push`, `--output type=registry`. Сверка по одной подстроке
    // `docker build --push` держалась на соседстве слов и обходилась перестановкой.
    it('путь слияния ничего не публикует в реестр', () => {
      for (const [name, text] of [
        ['scripts/ci.sh', CI_SH],
        ['ci.yml', CI_YML],
      ] as Array<[string, string]>) {
        expect([name, /--push\b/.test(text)]).toEqual([name, false]);
        expect([name, /\bdocker push\b/.test(text)]).toEqual([name, false]);
        expect([name, /type=registry/.test(text)]).toEqual([name, false]);
      }
      expect(CI_YML).not.toMatch(/^\s*push:\s*true\s*$/m);
    });

    it('deploy.yml по-прежнему собирает и публикует образ сам', () => {
      expect(DEPLOY_CODE).toContain('docker/build-push-action');
    });

    // `--target runner` в `ci.sh` и `build-push-action` без `target:` собирают одно и то
    // же ровно до тех пор, пока `runner` — конечная стадия. Новая стадия в конце
    // `Dockerfile` развела бы два пути молча: на слиянии проверялась бы промежуточная.
    it('runner — конечная стадия Dockerfile', () => {
      const stages = [...DOCKERFILE.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)].map((m) => m[1]);
      expect(stages.length).toBeGreaterThan(0);
      expect(stages[stages.length - 1]).toBe('runner');
    });
  });

  describe('границы окна обслуживания', () => {
    it('скрипт оповещения попадает в разреженный чекаут обоих job’ов', () => {
      // Без этой строки шаги ниже молча ничего не объявляют (в `deploy`) либо
      // роняют job (в `notify`), а канал остаётся пустым.
      for (const job of ['deploy', 'notify']) {
        expect([job, jobBody(job).some((line) => line.trim() === NOTIFIER_PATH)]).toEqual([
          job,
          true,
        ]);
      }
    });

    // Порядком, а не только наличием: объявление после `ssh` бесполезно — окно
    // к тому моменту уже открыто.
    it('начало объявляется до захода на сервер', () => {
      const announce = indexOfStep('deploy', OPENED);
      expect(indexOfStep('deploy', '📍 Mark server stage reached')).toBeGreaterThan(announce);
      expect(indexOfStep('deploy', '🚀 Deploy to Server')).toBeGreaterThan(announce);
    });

    it('окончание объявляется после дыма', () => {
      expect(indexOfStep('deploy', CLOSED)).toBeGreaterThan(
        indexOfStep('deploy', '📊 Verify Deployment'),
      );
    });

    // ⚠️ `success()` — условие шага по умолчанию, и само по себе оно ничего не меняет.
    // Закрепляется здесь не оно, а то, что условие **не** стало `always()`,
    // `!cancelled()` или `failure()`: «выкат завершён» после отказа — худший вид
    // молчания, чем отсутствие сообщения.
    it('окончание не объявляется на отказе', () => {
      expect(stepCondition(step('deploy', CLOSED))).toBe('${{ success() }}');
    });

    // Шаг, дописанный после объявления о завершении, снова растянул бы окно за
    // границу сообщения: «доступны» ушло бы в канал раньше, чем job закончил работу.
    it('окончание — последний шаг job’а deploy', () => {
      const all = steps(jobBody('deploy'));
      expect(all[all.length - 1].name).toBe(CLOSED);
    });

    // 🔴 Отмена прогона — третий исход, и без неё окно открывается и не закрывается
    // никогда: `CLOSED` отсеян `success()`, `FAILED` — своим `!cancelled()`.
    it('отмена прогона закрывает окно', () => {
      expect(stepCondition(step('notify', CANCELLED))).toBe('${{ cancelled() }}');
      expect(stepCondition(step('notify', FAILED))).toContain('!cancelled()');
    });

    // `T223` (`LEGACY-474`): уведомление об упавшем выкате называет исход отката, и берёт его
    // из выходов job `rollback`: пропуск отката пробой оставляет job `success`. Тело шага
    // исполняется bash до вызова отправителя - проверка по тексту пропускала бы перестановку веток.
    describe('уведомление знает исход отката', () => {
      const stageFor = (env: Record<string, string>): string => {
        const run = runBody(step('notify', FAILED));
        const cut = run.indexOf('bash scripts/notify_telegram.sh');
        expect(cut).toBeGreaterThan(0);
        const res = bash(`${run.slice(0, cut)}\nprintf '%s' "$STAGE"`, {
          CI_GATE_RESULT: 'success',
          CI_GATE_REASON: '',
          AUDIT_RESULT: 'success',
          BUILD_RESULT: 'success',
          DEPLOY_RESULT: 'failure',
          ROLLBACK_RESULT: 'success',
          DEPLOYED_LIVE: 'no',
          ROLLBACK_STEP: 'success',
          SERVER_STAGE_REACHED: 'true',
          VERSION: 'v1.0.0',
          RUN_URL: 'https://example.test/run',
          ...env,
        });
        expect(res.code).toBe(0);
        return res.out.split('\n').pop() ?? '';
      };

      it('rollback в needs, выходы job rollback прокинуты через env', () => {
        expect(jobBody('notify').find((l) => /^ {4}needs:/.test(l))).toMatch(/\brollback\b/);
        const body = step('notify', FAILED).lines.join('\n');
        expect(body).toMatch(/ROLLBACK_RESULT:\s*\$\{\{\s*needs\.rollback\.result\s*\}\}/);
        expect(body).toMatch(
          /DEPLOYED_LIVE:\s*\$\{\{\s*needs\.rollback\.outputs\.deployed_live\s*\}\}/,
        );
        expect(body).toMatch(
          /ROLLBACK_STEP:\s*\$\{\{\s*needs\.rollback\.outputs\.rollback_step\s*\}\}/,
        );
        const rollback = jobBody('rollback').join('\n');
        expect(rollback).toMatch(/deployed_live: \$\{\{ steps\.live\.outputs\.deployed_live \}\}/);
        expect(rollback).toMatch(/rollback_step: \$\{\{ steps\.rollback_step\.outcome \}\}/);
        expect(step('rollback', '⏪ Rollback Deployment').lines.join('\n')).toMatch(
          /^\s+id: rollback_step$/m,
        );
      });

      it.each([
        ['откат выполнен', {}, 'откат выполнен, прод на прошлой версии'],
        ['проба пропустила откат, job success', { DEPLOYED_LIVE: 'yes' }, 'откат пропущен'],
        ['шаг отката упал', { ROLLBACK_RESULT: 'failure', ROLLBACK_STEP: 'failure' }, 'ОТКАТ УПАЛ'],
        ['откат прерван', { ROLLBACK_RESULT: 'cancelled', ROLLBACK_STEP: '' }, 'откат прерван'],
        ['откат не запускался', { ROLLBACK_RESULT: 'skipped', ROLLBACK_STEP: '' }, 'не запускался'],
      ])('%s', (_name, env, expected) => {
        const stage = stageFor(env);
        expect(stage).toMatch(/^выкат \(failure\); /);
        expect(stage).toContain(expected);
      });

      it('откат пропущен job-условием - ровно «не запускался», без предупреждения', () => {
        expect(stageFor({ ROLLBACK_RESULT: 'skipped', ROLLBACK_STEP: '' })).toBe(
          'выкат (failure); откат не запускался: выкат до сервера не дошёл, прод не тронут',
        );
      });

      it('выкат прерван на сервере - предупреждение о миграциях', () => {
        expect(
          stageFor({ DEPLOY_RESULT: 'cancelled', ROLLBACK_RESULT: 'skipped', ROLLBACK_STEP: '' }),
        ).toContain('выкат (cancelled); откат не запускался, выкат прерван - прод мог остаться');
      });

      it('выкат прерван до сервера - прод не тронут, без тревоги о миграциях', () => {
        expect(
          stageFor({
            DEPLOY_RESULT: 'cancelled',
            ROLLBACK_RESULT: 'skipped',
            ROLLBACK_STEP: '',
            SERVER_STAGE_REACHED: '',
          }),
        ).toBe('выкат (cancelled); откат не запускался: выкат прерван до сервера, прод не тронут');
      });

      it('выкат не стартовал - об откате ни слова', () => {
        expect(
          stageFor({
            BUILD_RESULT: 'failure',
            DEPLOY_RESULT: 'skipped',
            ROLLBACK_RESULT: 'skipped',
          }),
        ).toBe('сборка (failure)');
      });
    });

    /**
     * 🔴 `T207` (14.12.2026). Проверок кода в `deploy.yml` больше нет, их отказ — это отказ
     * `ci_gate` (красный `ci.yml` на коммите). Он оставляет `deploy` в состоянии `skipped`,
     * поэтому без явного упоминания гейта отказ уходил бы в канал неверно: либо
     * уведомление не поднималось бы вовсе, либо называло бы стадией «выкат (skipped)» —
     * и человек шёл бы читать логи выката, которого не было. До `T207` то же держали
     * ветки `test` и `e2e` (`LEGACY-364`).
     *
     * ⚠️ Проверяется и условие шага, и то, что стадия считается по своей ветке:
     * одного `needs` в job'е мало — он лишь даёт доступ к результату, а решение
     * о тексте принимает `run`.
     */
    it('отказ гейта ci.yml поднимает уведомление и называется своей стадией', () => {
      const failed = step('notify', FAILED);

      expect(jobBody('notify').find((l) => /^ {4}needs:/.test(l))).toMatch(/\bci_gate\b/);
      expect(stepCondition(failed)).toContain("needs.ci_gate.result == 'failure'");
      expect(stepCondition(failed)).not.toMatch(/needs\.(test|e2e)\./);

      const body = failed.lines.join('\n');
      // Результат прокинут через `env`, а не подставлен в тело `run` выражением:
      // то же правило, что и для версии в этом же шаге.
      expect(body).toMatch(/CI_GATE_RESULT:\s*\$\{\{\s*needs\.ci_gate\.result\s*\}\}/);
      // И читается: переменная в окружении без ветки в `run` ничего не меняет.
      expect(runBody(failed)).toContain('"${CI_GATE_RESULT}" == "failure"');
      expect(body).toMatch(/STAGE="ci\.yml/);

      // Срок ожидания и красный прогон — разные стадии: по первой ждут, по второй чинят.
      // Причину отдаёт сам гейт выходом `reason`, а не догадка по результату job'а.
      expect(body).toMatch(/CI_GATE_REASON:\s*\$\{\{\s*needs\.ci_gate\.outputs\.reason\s*\}\}/);
      expect(runBody(failed)).toContain('"${CI_GATE_REASON}" == "timeout"');
      expect(body).toMatch(/STAGE="не дождались ci\.yml/);
      // Гейт, снятый по `timeout-minutes`, — `cancelled`: без своей ветки стадией
      // назвался бы выкат, которого не было.
      expect(runBody(failed)).toContain('"${CI_GATE_RESULT}" == "cancelled"');
      // Аудит на день выката (решение арбитра `T207 | LEGACY-450`) — тоже своя стадия.
      expect(stepCondition(failed)).toContain("needs.audit.result == 'failure'");
      expect(body).toMatch(/AUDIT_RESULT:\s*\$\{\{\s*needs\.audit\.result\s*\}\}/);
      expect(runBody(failed)).toContain('STAGE="аудит зависимостей');
      expect(jobBody('ci_gate').join('\n')).toMatch(
        /reason: \$\{\{ steps\.wait\.outputs\.reason \}\}/,
      );
    });

    // 🔴 Условие шага по умолчанию — `success()`, а он ложен и на отмене тоже. Чекаут без
    // `always()` пропускался бы ровно в том прогоне, где нужен `🚨 Notify Cancelled`, и
    // окно оставалось бы открытым навсегда при зелёном job'е.
    it('чекаут отправителя переживает отмену прогона', () => {
      expect(stepCondition(step('notify', '📥 Checkout Notifier'))).toBe('${{ always() }}');
    });

    // Скрипт — утилита, а не часть релиза: пришпиленный к выкатываемому тегу, он пропал бы
    // при повторном запуске прогона по старому тегу, и отказ выката не сообщился бы никуда.
    it('чекаут отправителя берёт ветку по умолчанию, а не выкатываемый ref', () => {
      expect(step('notify', '📥 Checkout Notifier').lines.join('\n')).toContain(
        'ref: ${{ github.event.repository.default_branch }}',
      );
    });

    // 🔴 Пропавший отправитель обязан краснеть, а не выходить нулём. Проверка `-f` с
    // `exit 0` в любом из четырёх шагов означает, что оповещение отключается правкой
    // одной строки `sparse-checkout`, а прогон остаётся зелёным.
    it.each(TELEGRAM_STEPS)('%s → %s не глушит пропажу отправителя', (job, name) => {
      expect(runBody(step(job, name))).not.toMatch(/!\s*-f\s+scripts\/notify_telegram\.sh/);
    });
  });

  // 🔴 Главная проверка файла: шаг обязан **звать** отправителя, а не просто
  // называться. Тело `run:` читается без комментариев, поэтому закомментированный
  // вызов равнозначен удалённому.
  describe('шаги действительно говорят в канал', () => {
    it.each(TELEGRAM_STEPS)('%s → %s зовёт notify_telegram.sh', (job, name) => {
      expect(runBody(step(job, name))).toContain(`bash ${NOTIFIER_PATH}`);
    });

    // Единственный отправитель — скрипт. Прямой `curl` в воркфлоу означает вторую
    // копию хардненинга, которая разъедется с первой незаметно.
    it('прямых обращений к Telegram в .github/workflows/** нет', () => {
      const offenders: string[] = [];
      for (const file of readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/.test(f))) {
        readFileSync(join(WORKFLOWS_DIR, file), 'utf8')
          .split(/\r?\n/)
          .forEach((line, index) => {
            if (!isComment(line) && line.includes('api.telegram.org')) {
              offenders.push(`${file}:${index + 1}`);
            }
          });
      }
      expect(offenders).toEqual([]);
      expect(NOTIFIER).toContain('api.telegram.org');
    });
  });

  describe('хардненинг отправителя', () => {
    // Telegram отвечает на отозванный токен 401, на выкинутого бота 403, на битый
    // chat_id 400 — и всё это с кодом возврата curl 0. Без разбора кода ответа шаг
    // зелёный, в логе пусто, до человека не дошло ничего (LEGACY-221).
    it('код ответа разбирается', () => {
      expect(NOTIFIER).toContain("-w '%{http_code}'");
      expect(NOTIFIER).toMatch(/!=\s*"200"/);
    });

    // Версия приходит из входа `workflow_dispatch` и может содержать `&`, `<`, `>`
    // (ветка `feature/a<b>`). При `parse_mode=HTML` Telegram на таком отвечает 400 —
    // сообщение не доходит именно тогда, когда оно нужно.
    it('текст экранируется и режим разбора передаётся', () => {
      expect(NOTIFIER).toContain('s/&/\\&amp;/g');
      expect(NOTIFIER).toContain('parse_mode=HTML');
    });

    // Отказ доставки не должен красить выкат: прод от молчания канала не сломан.
    it('скрипт не валит вызвавший его шаг', () => {
      expect(NOTIFIER).toMatch(/exit 0/);
      expect(NOTIFIER).toContain('set +e');
    });
  });

  describe('секреты не утекают в лог', () => {
    // 🔴 GitHub маскирует в логах только точные совпадения со значением секрета.
    // `set -x` печатает всю командную строку curl вместе с токеном в URL, `echo` —
    // напрямую. Проверяются оба места сразу: и скрипт, и тела шагов.
    const sources = (): Array<[string, string]> => [
      [NOTIFIER_PATH, NOTIFIER],
      ...TELEGRAM_STEPS.map(
        ([job, name]) => [`${job} → ${name}`, runBody(step(job, name))] as [string, string],
      ),
    ];

    it('ни set -x, ни печати токена', () => {
      for (const [name, text] of sources()) {
        expect([name, /^\s*set -x\b/m.test(text)]).toEqual([name, false]);
        expect([name, /echo[^\n]*TG_TOKEN/.test(text)]).toEqual([name, false]);
      }
    });

    it('секреты приходят через env шага', () => {
      for (const [job, name] of TELEGRAM_STEPS) {
        const text = step(job, name).lines.join('\n');
        const label = `${job} → ${name}`;
        expect([label, text.includes('TG_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}')]).toEqual([
          label,
          true,
        ]);
        expect([label, text.includes('TG_CHAT: ${{ secrets.TELEGRAM_CHAT_ID }}')]).toEqual([
          label,
          true,
        ]);
      }
    });

    // 🔴 Подстановка `${{ }}` происходит до shell. Версия — это либо имя тега, либо
    // свободный ввод `workflow_dispatch`: значение вида `x" "$(...)` исполнилось бы
    // прямо в шаге, где в окружении лежит токен бота. Значения приходят через `env`.
    it('в тело run: этих шагов не подставляются выражения', () => {
      for (const [job, name] of TELEGRAM_STEPS) {
        const label = `${job} → ${name}`;
        expect([label, runBody(step(job, name)).includes('${{')]).toEqual([label, false]);
      }
    });
  });

  // 🔴 Выкат по тегу и `git reset --hard origin/main` на сервере несовместимы: образ
  // собирается из `github.sha`, а рабочее дерево уезжало бы на вершину `main`.
  describe('сервер переводится на выкаченную ревизию', () => {
    it('чекаут по github.sha, а не по origin/main', () => {
      const body = runBody(step('deploy', '🚀 Deploy to Server'));
      expect(body).toContain('git checkout --detach --force ${{ github.sha }}');
      expect(body).not.toContain('reset --hard origin/main');
    });

    // Промах ревизии обязан краснеть до `prisma migrate deploy`, а не проявляться
    // контейнером, который не поднялся.
    it('совпадение HEAD с github.sha сверяется явно', () => {
      const body = runBody(step('deploy', '🚀 Deploy to Server'));
      expect(body).toContain('git rev-parse HEAD');
      expect(body).toMatch(/!=\s*"\$\{\{ github\.sha \}\}"/);
    });

    // 🔴 Вся привязка лежит внутри `if [[ -d ".git" ]]`. Без ветки `else` отсутствие
    // рабочего дерева (пересозданный сервер, ручное вмешательство) отменяло бы гарантию
    // беззвучно: образ поехал бы поверх `docker-compose.prod.yml` и `configs/**`, которые
    // лежат на диске с прошлого раза, и `📊 Verify Deployment` этого не увидит — он
    // сверяет версию API, а не compose.
    it('отсутствие рабочего дерева на сервере краснеет, а не пропускается', () => {
      const body = runBody(step('deploy', '🚀 Deploy to Server'));
      const guard = body.indexOf('if [[ -d ".git" ]]');
      expect(guard).toBeGreaterThan(-1);
      const tail = body.slice(guard);
      const elseAt = tail.indexOf('else');
      expect(elseAt).toBeGreaterThan(-1);
      // `exit 1` обязан стоять до закрытия того же `if`, а не где-то дальше по телу.
      const branch = tail.slice(elseAt, tail.indexOf('fi', elseAt));
      expect(branch).toContain('exit 1');
    });
  });

  // `scripts/*.sh` не читает ни eslint, ни tsc, ни jest. Проверка живёт в `scripts/ci.sh`;
  // `ci.yml` не запускается по тегу, поэтому выкат ждёт его зелёный прогон (`T207`).
  describe('синтаксис shell-скриптов проверяется на пути выката', () => {
    // 🔴 Регулярка привязана к началу строки, а не `toContain('bash -n')`: у шага есть
    // подпись `step "Shell script syntax (bash -n)"`, и сверка по вхождению подстроки
    // проходила бы на одной подписи — снятие самой команды уходило зелёным (проверено
    // мутацией 17.08.2026).
    const CALLS_BASH_N = /^\s*bash -n\s/m;

    it('scripts/ci.sh зовёт bash -n', () => {
      expect(CALLS_BASH_N.test(CI_SH)).toBe(true);
    });

    it('ci.yml зовёт scripts/ci.sh без условий, выкат ждёт его через ci_gate (T207)', () => {
      expectCiYmlRunsCiSh();
    });
  });
});
/**
 * Сторож очереди выката (`LEGACY-245`).
 *
 * После `LEGACY-241` тег `v*` — единственный автоматический путь на прод, а теги
 * ставят пачками, когда чинят неудачный релиз. Без `concurrency` два тега подряд
 * дают два одновременных прогона: два `prisma migrate deploy` против одной базы
 * и два пересоздания контейнера на одном сервере.
 *
 * Проверяется только `deploy.yml`. Кейс, написанный по всем файлам
 * `.github/workflows/**`, был бы неверен: `concurrency` для `ci.yml` — это
 * `LEGACY-240`, отдельная запись, и требования там **противоположны** —
 * группа обязана содержать `github.ref` и суффикс, уникальный на прогон для всего,
 * кроме `pull_request`, а отмена включена именно для него.
 */
describe('LEGACY-245: выкат встаёт в очередь, а не идёт вторым прогоном рядом', () => {
  // 🔴 Чёрного списка контекстов здесь быть не может: `github.run_number`,
  // `github.run_attempt`, `github.workflow_sha`, `inputs.*` и любой следующий пройдут
  // мимо любого перечисления, а каждый из них уникален на прогон — то есть `concurrency`
  // выключается целиком при зелёной спеке. Поэтому запрещены **все** подстановки, кроме
  // постоянных на все прогоны воркфлоу.
  const CONSTANT_CONTEXTS = ['github.workflow', 'github.repository'];

  const value = (key: string): string => concurrencyValue(LINES, 'deploy.yml', key);

  // 🔴 Отменённый посреди `prisma migrate deploy` выкат оставляет частично применённую
  // пачку миграций (`LEGACY-242`) — это хуже очереди. Значение сверяется точным
  // равенством: `cancel-in-progress: ${{ ... }}` тоже прошёл бы проверку на наличие.
  it('cancel-in-progress равен ровно false', () => {
    expect(value('cancel-in-progress')).toBe('false');
  });

  it('группа не разъезжается по прогонам', () => {
    const group = value('group');
    expect(group).not.toBe('');
    const rest = CONSTANT_CONTEXTS.reduce(
      (acc, ctx) =>
        acc.replace(new RegExp(`\\$\\{\\{\\s*${ctx.replace(/\./g, '\\.')}\\s*\\}\\}`, 'g'), ''),
      group,
    );
    // Сообщение печатает саму группу: иначе по `false !== true` не понять, что не так.
    expect([group, rest.includes('${{')]).toEqual([group, false]);
  });
});

/**
 * Сторож heredoc'ов выката (`LEGACY-246`).
 *
 * `ssh ... << EOF` **без кавычек** вокруг делимитера разворачивает тело shell'ом
 * раннера ещё до отправки: сервером считается только то, что вручную экранировано
 * через `\$`. На этом и потерялся `--no-backup` — переменная задавалась внутри
 * heredoc, то есть на сервере, а раскрывалась на раннере, где её нет.
 *
 * 🔴 Закрепляется не «экранирование расставлено правильно», а **закавыченный
 * делимитер**: это не одна из двух равноправных форм, а единственная, при которой
 * правило не надо помнить для каждого нового `$`. Заодно закрытым оказывается
 * `${{ secrets.ENV_PROD }}`: до кавычек **значение секрета** проходило через shell
 * раннера, и секрет вида `JWT_SECRET=a$bc` уезжал на прод обрезанным до `a`.
 *
 * Проверяются все heredoc'ы `ssh` в файле, а не только шаг выката: у job'а `rollback`
 * heredoc того же класса, и терять кавычки ему нельзя ровно так же.
 */
describe('LEGACY-246: тело heredoc уезжает на сервер как есть', () => {
  /**
   * Переменные, которые на сервере задаёт не сам heredoc, а окружение сессии `ssh`.
   * Список короткий намеренно: новая строка сюда должна стоить отдельного решения.
   */
  const SERVER_ENV = ['HOME', 'PATH', 'USER', 'SHELL', 'PWD'];

  /** Job'ы, в шагах которых бывает `ssh` с heredoc. */
  const SSH_JOBS = ['deploy', 'rollback'];

  interface Heredoc {
    /** Шаг, в котором открыт heredoc, — им подписаны находки. */
    step: string;
    delimiter: string;
    quoted: boolean;
    /** Строки шага до открывающей строки — здесь живут переменные раннера. */
    before: string[];
    /** Тело heredoc, вместе с комментариями: раннер разворачивает и их тоже. */
    body: string[];
  }

  /**
   * Строки job'а **с комментариями**. `jobBody` их вырезает, и сторож поверх него был бы
   * слеп к `$(...)` и обратным апострофам внутри shell-комментария heredoc'а — а
   * незакавыченное тело раскрывает их наравне с кодом.
   */
  const rawJobBody = (job: string): string[] => {
    const jobs = LINES.findIndex((line) => /^jobs:\s*$/.test(line));
    if (jobs === -1) throw new Error('в deploy.yml нет блока `jobs:`');
    const start = LINES.findIndex(
      (line, i) => i > jobs && new RegExp(`^ {2}${job}:\\s*$`).test(line),
    );
    if (start === -1) throw new Error(`в deploy.yml нет job'а \`${job}\``);
    const rest = LINES.slice(start + 1);
    const end = rest.findIndex((line) => /^ {0,2}\S/.test(line) && !isComment(line));
    return end === -1 ? rest : rest.slice(0, end);
  };

  /** Все heredoc'ы, открытые вызовом `ssh`, по всем job'ам файла. */
  const sshHeredocs = (): Heredoc[] => {
    const out: Heredoc[] = [];
    for (const job of SSH_JOBS) {
      for (const s of steps(rawJobBody(job))) {
        const at = s.lines.findIndex((line) => !isComment(line) && /\bssh\b.*<<-?\s*\S/.test(line));
        if (at === -1) continue;
        const opener = orFail(
          /<<-?\s*(['"]?)([A-Za-z_]\w*)\1\s*$/.exec(s.lines[at]) ?? undefined,
          `в шаге \`${s.name}\` не разобрана открывающая строка heredoc: ${s.lines[at].trim()}`,
        );
        const delimiter = opener[2];
        const rest = s.lines.slice(at + 1);
        const close = rest.findIndex((line) => line.trim() === delimiter);
        if (close === -1)
          throw new Error(`в шаге \`${s.name}\` не закрыт heredoc \`${delimiter}\``);
        out.push({
          step: s.name,
          delimiter,
          quoted: opener[1] !== '',
          before: s.lines.slice(0, at),
          body: rest.slice(0, close),
        });
      }
    }
    if (out.length === 0) throw new Error('в deploy.yml не нашлось ни одного heredoc `ssh`');
    return out;
  };

  /** Тело без подстановок GitHub: их делает Actions над текстом, до всякого shell. */
  const withoutActions = (h: Heredoc): string =>
    h.body.join('\n').replace(/\$\{\{[\s\S]*?\}\}/g, '');

  /** Имена, присвоенные в тексте: `NAME=`, `export NAME=`. */
  const assignedIn = (text: string): Set<string> =>
    new Set([...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)=/gm)].map((m) => m[1]));

  it('делимитер каждого heredoc ssh закавычен', () => {
    const unquoted = sshHeredocs()
      .filter((h) => !h.quoted)
      .map((h) => `${h.step}: << ${h.delimiter}`);
    expect(unquoted).toEqual([]);
  });

  // 🔴 Обратная сторона кавычек: переменную раннера внутрь такого heredoc уже не передать.
  // Ссылка на неё уедет на сервер как есть, а там её нет — под `set -u` это отказ, без
  // него пустая строка. Поэтому каждое имя, использованное в теле, обязано быть присвоено
  // **в этом же теле**.
  it('в закавыченном теле нет ссылок на переменные, заданные вне его', () => {
    const offenders: string[] = [];
    for (const h of sshHeredocs().filter((x) => x.quoted)) {
      const text = withoutActions(h);
      const assigned = assignedIn(text);
      // `${ИМЯ}`, `${ИМЯ:-…}`, `${#ИМЯ}` и голое `$ИМЯ` — имя берётся первым словом.
      for (const m of text.matchAll(/\$\{[#!]?([A-Za-z_]\w*)[^}]*\}|\$([A-Za-z_]\w*)/g)) {
        const name = m[1] ?? m[2];
        if (assigned.has(name) || SERVER_ENV.includes(name)) continue;
        offenders.push(`${h.step}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // Экранирование `\$` в закавыченном heredoc не безобидно: на сервер приедет литерал
  // `\$ИМЯ`, а не значение. Это прямой след прошлой формы, и он обязан краснеть.
  it('в закавыченном теле нет экранирования \\$ — оно уехало бы на сервер литералом', () => {
    const offenders: string[] = [];
    for (const h of sshHeredocs().filter((x) => x.quoted)) {
      for (const m of withoutActions(h).matchAll(/\\+\$/g)) offenders.push(`${h.step}: ${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  // 🔴 Вторая линия обороны на случай, если делимитер всё-таки потеряет кавычки: тогда
  // возвращается прежнее правило — всё серверное экранировано. Кейс выше краснеет первым,
  // этот не даёт незакавыченному heredoc'у уехать ещё и с потерянными подстановками.
  it('в незакавыченном теле всё серверное экранировано', () => {
    const offenders: string[] = [];
    for (const h of sshHeredocs().filter((x) => !x.quoted)) {
      const text = withoutActions(h);
      const runnerVars = assignedIn(h.before.join('\n'));
      // Экранирован тот `$`, перед которым нечётное число обратных слэшей: `\\$` — это
      // экранированный слэш плюс живая подстановка.
      for (const m of text.matchAll(/(\\*)([$`])/g)) {
        if (m[1].length % 2 === 1) continue;
        const tail = text.slice((m.index ?? 0) + m[0].length);
        const name = /^\{?([A-Za-z_]\w*)/.exec(tail)?.[1];
        if (m[2] === '$' && name !== undefined && runnerVars.has(name)) continue;
        offenders.push(`${h.step}: ${m[2]}${tail.slice(0, 12)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // 🔴 Проверяются именно аргументы вызова, а не вхождение в тело: перенос `$BACKUP_FLAG`
  // в соседний `echo` с удалением из строки вызова оставил бы кейс, написанный по всему
  // heredoc, зелёным — а галка `skip_backup_emergency` снова не делала бы ничего. Это и
  // есть симптом `LEGACY-246`.
  it('флаг пропуска бэкапа собирается и стоит в аргументах deploy_production.sh', () => {
    const deploy = orFail(
      sshHeredocs().find((h) => h.step === '🚀 Deploy to Server'),
      'в job `deploy` нет шага `🚀 Deploy to Server` с heredoc `ssh`',
    );
    const body = deploy.body.join('\n');
    expect(body).toContain('BACKUP_FLAG="--no-backup"');

    // Вызов — открывающая строка плюс все продолжения через `\`.
    const at = deploy.body.findIndex((line) => /\.\/scripts\/deploy_production\.sh\b/.test(line));
    expect(at).toBeGreaterThan(-1);
    const args: string[] = [];
    for (let i = at; i < deploy.body.length; i += 1) {
      args.push(deploy.body[i]);
      if (!/\\\s*$/.test(deploy.body[i])) break;
    }
    expect(args.join('\n')).toMatch(/(^|\s)\$BACKUP_FLAG(\s|$)/m);
  });

  // `F09-9`: ключи DataForSEO лежат отдельными секретами и пишутся в `.env.prod` после `ENV_PROD`
  // (повтор имени — побеждает последняя строка). Пустой секрет строки не даёт: иначе он стёр бы
  // значение из `ENV_PROD`. Значение — в одинарных кавычках: без них compose раскрывает `$`.
  it('`.env.prod` — ENV_PROD, за ним ключи DataForSEO, и больше ничего', () => {
    const deploy = orFail(
      sshHeredocs().find((h) => h.step === '🚀 Deploy to Server'),
      'в job `deploy` нет шага `🚀 Deploy to Server` с heredoc `ssh`',
    );
    const from = deploy.body.findIndex((line) => line.trim() === "cat > .env.prod << 'ENVEOF'");
    expect(from).toBeGreaterThan(-1);
    const body = deploy.body.slice(from + 1).map((line) => line.trim());
    const keyLine = (name: string): string =>
      `\${{ secrets.${name} && format('${name}=''{0}''', secrets.${name}) || '' }}`;
    expect(body.slice(0, body.indexOf('ENVEOF'))).toEqual([
      '${{ secrets.ENV_PROD }}',
      keyLine('DATAFORSEO_LOGIN'),
      keyLine('DATAFORSEO_PASSWORD'),
    ]);
  });
});

/**
 * Сторож обратной совместимости миграций (`LEGACY-242`, ADR-018).
 *
 * Релиз несёт всё, что слито с прошлого тега (`LEGACY-241`), а `prisma migrate deploy`
 * применяет каталоги по одному и **не** оборачивает пачку в транзакцию. Отказ на пятой
 * миграции из семи оставляет четыре применёнными. Пережить это можно ровно пока предыдущий
 * образ работает на новой схеме — то есть пока в миграции нет разрушающей конструкции.
 * Откат здесь откатывает **образ**, а не схему, поэтому проверка и делает откат осмысленным.
 *
 * Проверка заводится в **оба** пути: `ci.yml` не запускается по тегу `v*`, `deploy.yml` —
 * на pull request. Шаг, заведённый только в одном, на втором отсутствует молча
 * (`LEGACY-207`, `LEGACY-209`).
 */
describe('LEGACY-242: разрушающая миграция краснеет на пути выката', () => {
  const SELF_TEST = 'yarn check-migration-compat:self-test';
  const RUN = 'yarn check-migration-compat';

  // 🔴 Блок сверяется целиком и по отступу, а не вхождением подстроки. Мутации, которые
  // проходили при сверке по вхождению: `… .mjs --self-test` вторым вызовом (шаг зелёный
  // всегда), `… || true`, и обёртка блока в `if [[ … ]]; then … fi` — последняя не меняет
  // ни одной строки, только отступ, и сторож переставал вызываться вовсе.
  it('scripts/ci.sh зовёт сторож сразу после своей шапки, без обёрток', () => {
    const lines = CI_SH_RAW.split(/\r?\n/);
    const at = lines.findIndex((l) => l === 'step "Migration backwards-compatibility check"');
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1, at + 3)).toEqual([SELF_TEST, RUN]);

    // 🔴 И на верхнем уровне скрипта. Обёртка `if [[ "${RUN_COMPAT:-0}" == "1" ]]; then … fi`
    // не меняет ни одной строки блока — только его окружение, — и сторож переставал
    // вызываться вовсе при зелёной сверке содержимого.
    let depth = 0;
    for (const line of lines.slice(0, at)) {
      if (/^\s*(?:if|for|while|until|case)\b/.test(line) && !/^\s*#/.test(line)) depth += 1;
      if (/^\s*(?:fi|done|esac)\b/.test(line)) depth -= 1;
    }
    expect([`вложенность блока перед шагом`, depth]).toEqual([`вложенность блока перед шагом`, 0]);
  });

  // 🔴 `T207` (14.12.2026). До снятия job'а `test` из `deploy.yml` здесь равенством строк
  // сверялся его шаг сторожа: набор `toContain` пропускал `if:` на шаге (`LEGACY-222`)
  // и глушение шага ключом `continue-on-error`. Теперь сторож идёт только в `scripts/ci.sh` (кейс выше),
  // и на пути выката его держит зелёный `ci.yml` на том же коммите.
  it('ci.yml зовёт scripts/ci.sh со сторожем, deploy.yml его не повторяет (T207)', () => {
    expectCiYmlRunsCiSh();
    expect(DEPLOY_CODE).not.toContain('check-migration-compat');
  });

  it('сторож и его самопроверка объявлены в package.json ровно так, как вызываются', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['check-migration-compat']).toBe('node scripts/check-migration-compat.mjs');
    expect(pkg.scripts['check-migration-compat:self-test']).toBe(
      'node scripts/check-migration-compat.mjs --self-test',
    );
  });

  // Список исключений — не свалка. Форма записи закрепляется здесь, а содержательные
  // проверки (запись про несуществующую миграцию, про миграцию без разрушающих конструкций,
  // про конструкцию, которой в файле нет) живут в self-test самого сторожа.
  it('у каждого исключения есть причина и перечень конструкций', () => {
    const raw = JSON.parse(
      readFileSync(join(ROOT, 'scripts', 'migration-compat-allowlist.json'), 'utf8'),
    ) as { allowed: Record<string, { reason?: string; constructs?: string[] }> };
    const entries = Object.entries(raw.allowed);
    expect(entries.length).toBeGreaterThan(0);
    const broken = entries
      .filter(
        ([, e]) =>
          typeof e.reason !== 'string' ||
          e.reason.trim().length < 10 ||
          !Array.isArray(e.constructs) ||
          e.constructs.length === 0,
      )
      .map(([name]) => name);
    expect(broken).toEqual([]);
  });
});

/**
 * Сторож самого отката (`LEGACY-243`).
 *
 * Job `rollback` покрыл теговый выкат, и тело шага перестало быть безразличным: до
 * 18.08.2026 оно заходило в `/opt/books/app`, где скрипта нет, и печатало
 * «Rollback script not found!». Job срабатывает так редко, что мёртвую строку никто не
 * наблюдал месяцами — поэтому её и закрепляем.
 */
describe('LEGACY-243: откат заходит туда, где лежит скрипт, и зовёт его', () => {
  const rollbackStep = (): string => runBody(step('rollback', '⏪ Rollback Deployment'));

  it('откат работает в каталоге рабочего дерева', () => {
    const body = rollbackStep();
    expect(body).toMatch(/^\s*cd \/opt\/books\/app\/src\s*$/m);
    expect(body).not.toMatch(/^\s*cd \/opt\/books\/app\s*$/m);
  });

  it('откат зовёт deploy_production.sh, а не печатает сообщение', () => {
    expect(rollbackStep()).toMatch(/\.\/scripts\/deploy_production\.sh --rollback --force/);
  });

  // 🔴 `save_current_state` берёт ревизию из `DEPLOY_PREVIOUS_SHA`, и снять её обязан шаг
  // выката — до `git checkout --detach --force`. Иначе скрипт считает `git rev-parse HEAD`
  // уже после чекаута, пишет в `.rollback_info` выкатываемую ревизию, и откат откатывается
  // на неё же. Порядок проверяется по позициям в теле, а не наличием строк.
  it('предыдущая ревизия снимается до чекаута и уезжает в скрипт', () => {
    const body = runBody(step('deploy', '🚀 Deploy to Server'));
    const captured = body.indexOf('DEPLOY_PREVIOUS_SHA=$(git rev-parse HEAD');
    const exported = body.indexOf('export DEPLOY_PREVIOUS_SHA');
    const checkout = body.indexOf('git checkout --detach --force');
    expect(captured).toBeGreaterThan(-1);
    expect(exported).toBeGreaterThan(captured);
    expect(checkout).toBeGreaterThan(exported);
  });
});

/**
 * Сторож наблюдения за очередью выката (`LEGACY-249`).
 *
 * `concurrency` держит на группу один выполняющийся прогон и один ожидающий; третий,
 * встав в очередь, отменяет ожидавшего. Такой прогон не запускает ни одного job'а, поэтому
 * изнутри `deploy.yml` он не наблюдаем вовсе: `if: cancelled()` вычисляется только внутри
 * запущенного job'а. Смотреть на это может лишь отдельный воркфлоу на `workflow_run`.
 */
describe('LEGACY-249: снятый из очереди прогон не исчезает молча', () => {
  const WATCHDOG = 'deploy-queue-watchdog.yml';
  const RAW = readFileSync(join(WORKFLOWS_DIR, WATCHDOG), 'utf8');
  const CODE = stripComments(RAW);
  const line = (re: RegExp): string =>
    orFail(
      CODE.split(/\r?\n/).find((l) => re.test(l)),
      `в ${WATCHDOG} нет строки ${String(re)}`,
    ).trim();

  it('сторож смотрит на завершение выката снаружи', () => {
    expect(CODE).toMatch(/^on:\s*$/m);
    expect(CODE).toMatch(/^\s*workflow_run:\s*$/m);
    expect(line(/^\s*workflows:/)).toBe("workflows: ['📦 Production Deployment']");
    expect(line(/^\s*types:/)).toBe('types: [completed]');
    // Имя обязано совпадать с именем самого выката, иначе `workflow_run` не сработает
    // ни разу и сторож будет зелёным ровно потому, что мёртв.
    expect(LINES[0]).toBe('name: 📦 Production Deployment');
  });

  // Равенством, а не вхождением: `… == 'cancelled' || … == 'failure'` оставило бы подстроку
  // на месте и задублировало `🚨 Notify Failure` на каждом упавшем выкате.
  it('сторож реагирует ровно на отменённые прогоны', () => {
    expect(line(/^\s*if:.*conclusion/)).toBe(
      "if: ${{ github.event.workflow_run.conclusion == 'cancelled' }}",
    );
  });

  // 🔴 Запрашивать надо job'ы **наблюдаемого** прогона. `RUN_ID: ${{ github.run_id }}` —
  // свой собственный — оставляет и `/jobs`, и разбор ответа на месте, но условие отправки
  // не выполняется никогда: сторож зелёный ровно потому, что мёртв.
  it('сторож спрашивает про наблюдаемый прогон, а не про свой', () => {
    expect(line(/^\s*RUN_ID:/)).toBe('RUN_ID: ${{ github.event.workflow_run.id }}');
    expect(CODE).toContain('/jobs');
  });

  // 🔴 Признак — «отработал ли job `notify` наблюдаемого прогона», а не число job'ов:
  // считать стартовавшие значило бы угадывать, заводит ли GitHub записи job'ов для прогона,
  // который стоит в очереди. Имя сверяется с тем, что реально написано в `deploy.yml`.
  it('сообщение уходит только про прогон, о котором в канал ещё не сказали', () => {
    const notifyName = orFail(
      jobBody('notify')
        .find((l) => /^ {4}name:/.test(l))
        ?.replace(/^ {4}name:\s*/, '')
        .trim(),
      'у job `notify` в deploy.yml нет имени',
    );
    expect(CODE).toContain(`--arg name "${notifyName}"`);
    expect(line(/^\s*if:.*steps\.jobs/)).toBe("if: ${{ steps.jobs.outputs.reported == '0' }}");
    expect(CODE).toMatch(/reported=\$\{reported\}/);
  });

  it('сторож зовёт того же отправителя, а не свой curl', () => {
    expect(CODE).toContain(`bash ${NOTIFIER_PATH}`);
    expect(CODE).not.toContain('api.telegram.org');
    expect(CODE).toContain('TG_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}');
    expect(CODE).toContain('TG_CHAT: ${{ secrets.TELEGRAM_CHAT_ID }}');
  });

  // Строкой целиком, а не вхождением пути: `scripts/notify_telegram.sh` уже есть в теле
  // шага отправки, поэтому подмена выкачиваемого файла проверку по вхождению проходила.
  it('в разреженный чекаут попадает именно отправитель', () => {
    const at = CODE.split(/\r?\n/).findIndex((l) => /^\s*sparse-checkout:\s*\|\s*$/.test(l));
    expect(at).toBeGreaterThan(-1);
    expect(CODE.split(/\r?\n/)[at + 1].trim()).toBe(NOTIFIER_PATH);
    expect(line(/^\s*ref:/)).toBe('ref: ${{ github.event.repository.default_branch }}');
  });

  // Без `actions: read` вызов `gh api …/jobs` отдаёт 403, шаг падает, сообщения нет —
  // и увидеть это можно только на живом снятии прогона из очереди, то есть примерно никогда.
  it('у сторожа есть право читать список job’ов', () => {
    expect(CODE).toMatch(/^permissions:\s*$/m);
    expect(line(/^\s*actions:/)).toBe('actions: read');
  });

  // 🔴 Сторож обязан отработать, пока очередь занята. Попади он в группу `production-deploy`,
  // он сообщил бы о снятом прогоне после окончания выката — либо был бы снят из очереди
  // ровно тем же способом, о котором обязан рассказывать.
  it('сторож не встаёт в очередь выката', () => {
    expect(CODE).not.toContain('production-deploy');
  });
});

/**
 * Отмена устаревших прогонов на пути слияния (`LEGACY-240`).
 *
 * Три push подряд в ветку запроса на слияние давали три параллельных прогона `e2e`,
 * каждый со своими postgres и redis, и все занимали раннеры до конца.
 *
 * 🔴 Здесь ошибиться можно в обе стороны, и обе ошибки тихие.
 *
 * Первая — включить в группу push в `main`. Это **не** лечится `cancel-in-progress`:
 * очередь GitHub в группе глубиной один, и третий вставший в неё прогон отменяет
 * ожидавшего независимо от значения. Три слияния за 6–9 минут прогона `e2e` оставили бы
 * средний коммит `main` без единого job'а, и увидеть это можно только по пропавшему
 * прогону в истории. Поэтому суффикс группы для всего, кроме `pull_request`, —
 * `github.run_id`: он уникален на прогон.
 *
 * Вторая — сделать группу уникальной **всегда**: `concurrency` тогда выключен целиком,
 * `LEGACY-240` регрессирует, а проверка «в группе есть `github.ref`» этого не видит.
 * Ровно поэтому первая версия этой спеки, сверявшая группу через `toContain`, была
 * негодной: она пропускала собственную починку блокера. Группа сверяется **равенством**.
 */
describe('LEGACY-240: устаревший прогон на слиянии отменяется, прогон main не встаёт в очередь', () => {
  const value = (key: string): string => concurrencyValue(CI_LINES, 'ci.yml', key);

  const GROUP =
    "${{ github.workflow }}-${{ github.ref }}-${{ github.event_name == 'pull_request' && 'pr' || github.run_id }}";

  // Равенство, а не `toContain`: `${{ github.event_name == 'pull_request' || true }}`
  // и голое `true` содержат нужную подстроку и отменяют прогоны ветки по умолчанию.
  it('отмена включена ровно для запроса на слияние', () => {
    expect(value('cancel-in-progress')).toBe("${{ github.event_name == 'pull_request' }}");
  });

  // 🔴 Равенством целиком. Любая из трёх частей, снятая по отдельности, ломает свою
  // половину правила, и ни одна поломка не наблюдаема иначе как пропавшим прогоном.
  it('группа записана ровно так, как требуют обе половины правила', () => {
    expect(value('group')).toBe(GROUP);
  });

  // Те же два требования, но по отдельности и с внятным сообщением: кейс выше говорит
  // «строка не та», а эти два — какая именно половина правила нарушена.
  it('прогон push в main получает собственную группу', () => {
    expect(value('group')).toContain('github.run_id');
  });

  it('прогоны одной ветки запроса на слияние делят группу', () => {
    const group = value('group');
    expect(group).toContain('${{ github.ref }}');
    expect(group).toContain("github.event_name == 'pull_request'");
  });

  /**
   * 🔴 Оба значения выше опираются на событие `pull_request`. Убери его из триггеров —
   * и `cancel-in-progress` станет тождественно ложным, а суффикс группы — всегда
   * уникальным: `concurrency` выключен целиком при четырёх зелёных кейсах выше.
   * Заодно закреплено, что путь слияния вообще срабатывает на оба события.
   */
  it('оба события, на которых держатся значения выше, объявлены', () => {
    const on = topLevelBlockOf(CI_LINES, 'ci.yml', 'on');
    expect(on.some((line) => /^ {2}pull_request:/.test(line))).toBe(true);
    expect(on.some((line) => /^ {2}push:/.test(line))).toBe(true);
    const at = on.findIndex((line) => /^ {2}push:/.test(line));
    const rest = on.slice(at + 1);
    const end = rest.findIndex((line) => /^ {0,2}\S/.test(line));
    expect((end === -1 ? rest : rest.slice(0, end)).join('\n')).toContain('branches: [main]');
  });
});

/**
 * Плавающий тег образа (`LEGACY-244`).
 *
 * `latest` ставился по условию `is_default_branch`. После `LEGACY-241` воркфлоу на push
 * в `main` не ходит, а на push тега ветка по умолчанию ложна — значит на автоматическом
 * пути тег не двигался вовсе. Оставался один путь, где он двигался: ручной запуск с
 * `main`, то есть `latest` указывал на непомеченную ревизию ровно тогда, когда кто-то
 * катал ветку руками. Отказ тихий и вылезает вне конвейера: потянувший `:latest` для
 * отладки или восстановления получает не тот образ и не узнаёт об этом.
 *
 * 🔴 Условие сужено втрое, и каждая часть закрывает свой сценарий: событие — ручной
 * перекат старого тега ради отката (он бы переставил `latest` назад), тип ссылки —
 * собственно релизный путь, дефис в имени — пред-релизы (`v1.2.0-rc1` не должен
 * становиться `latest`). Сверяется строка целиком: снятая часть не наблюдаема ничем,
 * кроме реестра, а туда никто не смотрит до инцидента.
 */
describe('LEGACY-244: latest указывает на последний релиз', () => {
  const metaTags = (): string[] => {
    const lines = step('build', '🏷️ Extract Metadata').lines;
    const at = lines.findIndex((line) => /^\s*tags:\s*\|\s*$/.test(line));
    if (at === -1) throw new Error('в шаге `🏷️ Extract Metadata` нет блока `tags: |`');
    return lines.slice(at + 1).filter((line) => /^\s+type=/.test(line));
  };

  it('latest ставится только на push релизного тега', () => {
    // 🔴 Ровно одна строка, а не первое совпадение: `docker/metadata-action` применяет
    // **все** записи списка, поэтому вторая строка `type=raw,value=latest,enable=true`
    // под первой вернула бы тег на ручной перекат и на пред-релиз, а поиск первого
    // совпадения остался бы зелёным. Тот же урок, что в `concurrencyValue` и `key`.
    const latest = metaTags().filter((line) => line.includes('value=latest'));
    expect(latest.map((line) => line.trim())).toEqual([
      'type=raw,value=latest,' +
        "enable=${{ github.event_name == 'push' && github.ref_type == 'tag' " +
        "&& !contains(github.ref_name, '-') }}",
    ]);
  });

  // 🔴 Отдельным кейсом, потому что `is_default_branch` — это не «другое значение», а
  // ровно то условие, при котором тег перестал обновляться: воркфлоу на ветку не ходит.
  it('условие ветки по умолчанию не вернулось ни к одному тегу', () => {
    expect(metaTags().join('\n')).not.toContain('is_default_branch');
  });
});

/**
 * Вход `environment` (`LEGACY-247`).
 *
 * Вариант `staging` не переключал ничего: ssh шёл на `vars.PRODUCTION_SERVER`, дым — на
 * `vars.PRODUCTION_DOMAIN`, миграции применялись к боевой базе. Вход `workflow_dispatch`,
 * который не меняет поведения, опаснее отсутствующего: он читается как предохранитель.
 *
 * 🔴 Проверяется не отсутствие слова `staging`, а **обеспеченность каждого варианта**:
 * запрет на слово держался бы ровно до первого `preprod`, а правило здесь общее — вариант
 * существует тогда, когда у него есть свои адреса.
 */
describe('LEGACY-247: у каждого варианта окружения есть свои адреса', () => {
  /**
   * Варианты входа `environment`, и именно его: поиск первого блока `options:` внутри
   * `on:` начал бы проверять соседний `choice`-вход, заведённый выше, а `environment`
   * перестал бы проверяться вовсе.
   */
  const options = (): string[] => {
    const lines = topLevelBlock('on');
    const input = lines.findIndex((line) => /^\s{6}environment:\s*$/.test(line));
    if (input === -1) throw new Error('во входах `workflow_dispatch` нет `environment:`');
    const body = lines.slice(input + 1);
    const bodyEnd = body.findIndex((line) => /^\s{0,6}\S/.test(line));
    const own = bodyEnd === -1 ? body : body.slice(0, bodyEnd);
    const at = own.findIndex((line) => /^\s{8}options:\s*$/.test(line));
    if (at === -1) throw new Error('у входа `environment` нет блока `options:`');
    const rest = own.slice(at + 1);
    const end = rest.findIndex((line) => !/^\s{10}- /.test(line));
    return (end === -1 ? rest : rest.slice(0, end)).map((line) => line.trim().replace(/^- /, ''));
  };

  /** Строки, где берётся адрес сервера или домена из переменных репозитория. */
  const addressLines = (): string[] =>
    DEPLOY_CODE.split(/\r?\n/).filter((line) => /vars\.[A-Z0-9_]+_(SERVER|DOMAIN)/.test(line));

  it('варианты вообще перечислены', () => {
    expect(options().length).toBeGreaterThan(0);
  });

  it.each([['SERVER'], ['DOMAIN']])('каждый вариант обеспечен своей переменной %s', (suffix) => {
    for (const option of options()) {
      const variable = `vars.${option.toUpperCase()}_${suffix}`;
      // Сообщение печатает вариант: по `false !== true` не понять, какой из них голый.
      expect([option, DEPLOY_CODE.includes(variable)]).toEqual([option, true]);
    }
  });

  /**
   * 🔴 Кейс выше сам по себе негоден и оставлен только как источник внятного сообщения:
   * он ловит литерал `vars.STAGING_SERVER` где угодно в файле, а рядом, в шаге сводки,
   * уже стоит `echo "Server: ${{ vars.PRODUCTION_SERVER }}"` — то есть форма, которой
   * достаточно, чтобы вернуть `staging` в `options` при неизменном поведении: ssh, дым
   * и `environment.url` остались бы на `PRODUCTION_*`. Ровно этот дефект `LEGACY-247` и
   * закрывает, поэтому обеспеченность проверяется по **месту использования**: как только
   * вариантов больше одного, каждая строка, берущая адрес, обязана выбирать его по входу.
   */
  it('при нескольких вариантах адрес выбирается по входу, а не прибит к одному', () => {
    if (options().length < 2) return;
    for (const line of addressLines()) {
      expect([line.trim(), /inputs\.environment/.test(line)]).toEqual([line.trim(), true]);
    }
  });

  // Пока вариант один, действует обратное требование: адреса обязаны быть его, то есть
  // никаких других префиксов в файле быть не может. Иначе «единственный вариант» — слово.
  it('при единственном варианте все адреса принадлежат ему', () => {
    const only = options();
    if (only.length !== 1) return;
    const prefix = only[0].toUpperCase();
    for (const line of addressLines()) {
      const used = [...line.matchAll(/vars\.([A-Z0-9_]+)_(?:SERVER|DOMAIN)/g)].map((m) => m[1]);
      expect([line.trim(), used.every((name) => name === prefix)]).toEqual([line.trim(), true]);
    }
  });
});

/**
 * Состав образа и его уязвимости на пути слияния (`LEGACY-248`).
 *
 * Оба шага жили только в job `build` файла `deploy.yml`. До `LEGACY-241` она срабатывала
 * на каждый push в `main`; со снятием триггера отчёт стал появляться только на теге —
 * когда решение о релизе уже принято, а смотрят его на запросе на слияние.
 *
 * 🔴 Это наблюдение, а не гейт: у обоих шагов `continue-on-error: true`, у скана ещё и
 * `fail-build: false`. Покраснеть они не могут по построению, значит их пропажу не
 * заметит ни один прогон — держит её только эта спека (`LEGACY-207`, `LEGACY-209`).
 */
describe('LEGACY-248: состав образа описывается на обоих путях', () => {
  const ciStep = (job: string, name: string): Step =>
    orFail(
      steps(jobBodyOf(CI_LINES, 'ci.yml', job)).find((s) => s.name === name),
      `в job \`${job}\` файла ci.yml нет шага \`${name}\``,
    );

  /**
   * Значение ключа внутри шага (`uses:`, `image:`, `tags:`, `load:`).
   *
   * 🔴 Ровно одно вхождение, как и в `concurrencyValue`: вторая строка `push: true`,
   * дописанная под первой, вернула бы `false` поиском первого совпадения, а какая из
   * двух доедет до action — на усмотрение парсера.
   */
  const key = (s: Step, name: string): string => {
    const found = s.lines.filter((l) => new RegExp(`^\\s*${name}:\\s`).test(l));
    expect([s.name, name, found.length]).toEqual([s.name, name, 1]);
    const raw = found[0].replace(new RegExp(`^\\s*${name}:\\s*`), '').trim();
    // Концевой комментарий YAML частью значения не является: у половины этих ключей
    // рядом стоит пояснение (`continue-on-error: true # Don't block deployment…`),
    // и без среза сверка равенством ловила бы текст комментария. У значения в кавычках
    // `#` — обычный символ, поэтому там не режем.
    return /^['"]/.test(raw) ? raw : raw.replace(/\s+#.*$/, '').trim();
  };

  const SBOM = '📋 Generate SBOM';
  const SCAN = '🔍 Security Scan';
  const USES: Array<[string, string]> = [
    [SBOM, 'anchore/sbom-action'],
    [SCAN, 'anchore/scan-action'],
  ];
  // `T223` (решение арбитра `T223 | LEGACY-458`): имя action литералом, SHA - равенством двух
  // путей и формой 40 hex. Литеральный SHA краснил бы каждый PR dependabot; закрепление
  // и один SHA на action во всех воркфлоу держат отдельные тесты ниже.
  const pinnedOn = (action: string): RegExp =>
    new RegExp(`^${action.replace(/[/.-]/g, '\\$&')}@[0-9a-f]{40}$`);

  // 🔴 Обе стороны сверяются **одной и той же** строкой с версией. Пока теговый путь
  // проверялся регуляркой `/^anchore\//`, апгрейд действия в одном файле проходил
  // зелёным: на слиянии смотрят отчёт одного сканера, релиз описывает другой, и
  // расхождение не читается никем — оба шага стоят с `continue-on-error`.
  it.each(USES)('шаг %s зовёт %s на обоих путях', (name, uses) => {
    const onCi = key(ciStep('image', name), 'uses');
    expect(onCi).toMatch(pinnedOn(uses));
    expect(key(step('build', name), 'uses')).toBe(onCi);
  });

  // 🔴 Главное отличие от тегового пути: там образ уже в реестре, здесь его туда не
  // публикуют. Без `load: true` собранный образ существует только слоями в кэше buildx,
  // и оба шага молча описывали бы пустоту — `continue-on-error` это ещё и скроет.
  it('на пути слияния сканируется образ, собранный здесь же', () => {
    const built = ciStep('image', 'Build image (no push)');
    expect(key(built, 'load')).toBe('true');
    const tag = key(built, 'tags');
    expect(tag).not.toContain('ghcr.io');
    expect(key(ciStep('image', SBOM), 'image')).toBe(tag);
    expect(key(ciStep('image', SCAN), 'image')).toBe(tag);
  });

  // То же требование для тегового пути: там образ берётся из реестра, и сверять его надо
  // с тем, что действительно собрано и опубликовано, — иначе опечатка в теге даёт пустой
  // SBOM и пустой скан, а `continue-on-error` это скрывает.
  /**
   * 🔴 Ссылка выводится из блока `tags:` шага метаданных, а не записана литералом рядом.
   * Литерал сверял бы текст с текстом: убери из `tags:` строку `type=raw,value=<версия>`,
   * и оба шага начнут описывать тег, которого в реестре нет, — при `continue-on-error`
   * это пустой отчёт и зелёный прогон. Проверяется, что образ собран из образов реестра
   * и что его версия — та же, что публикуется.
   */
  it('на теговом пути сканируется опубликованная версия', () => {
    const meta = step('build', '🏷️ Extract Metadata');
    const at = meta.lines.findIndex((line) => /^\s*tags:\s*\|\s*$/.test(line));
    const tags = meta.lines.slice(at + 1).filter((line) => /^\s+type=/.test(line));
    const version = '${{ steps.version.outputs.version }}';
    expect(tags.some((line) => line.trim() === `type=raw,value=${version}`)).toBe(true);

    const images = key(meta, 'images');
    for (const name of [SBOM, SCAN]) {
      expect([name, key(step('build', name), 'image')]).toEqual([name, `${images}:${version}`]);
    }
  });

  // Путь слияния по-прежнему ничего не публикует: `load` — не `push`.
  it('загрузка образа в демон не превратилась в публикацию', () => {
    expect(key(ciStep('image', 'Build image (no push)'), 'push')).toBe('false');
  });

  /**
   * 🔴 Неблокирующий режим — решение, а не случайность, и закрепить его надо в обе
   * стороны. Снять `continue-on-error` со скана значит заблокировать все запросы на
   * слияние первым же CVE в базовом образе, который никто не выбирал и не может убрать
   * правкой кода; вернуть `fail-build: true` — то же самое другим способом. Ни то ни
   * другое не краснеет: шаг просто начинает валить чужие прогоны.
   */
  it.each([[SBOM], [SCAN]])('шаг %s остаётся наблюдением, а не гейтом, на обоих путях', (name) => {
    expect(key(ciStep('image', name), 'continue-on-error')).toBe('true');
    expect(key(step('build', name), 'continue-on-error')).toBe('true');
  });

  it('скан не валит сборку ни на одном пути', () => {
    expect(key(ciStep('image', SCAN), 'fail-build')).toBe('false');
    expect(key(step('build', SCAN), 'fail-build')).toBe('false');
  });

  /**
   * 🔴 Без выгруженного отчёта «наблюдение» остаётся словом: при отказе самого сканера
   * шаг зелёный и в логе нет ничего, что отличало бы это от чистого образа. SBOM
   * выкладывает себя сам (`artifact-name`), скану нужен отдельный шаг — и он обязан
   * выполняться при `always()`, иначе пропадёт ровно в том случае, ради которого заведён.
   */
  const UPLOAD = '📤 Upload Scan Report';

  it.each([
    ['ci.yml', () => ciStep('image', UPLOAD), () => ciStep('image', SCAN)],
    ['deploy.yml', () => step('build', UPLOAD), () => step('build', SCAN)],
  ] as Array<[string, () => Step, () => Step]>)(
    'отчёт скана выкладывается артефактом на пути %s',
    (_file, upload, scan) => {
      // Версия равенством, а не `/^actions\/upload-artifact@/`: ровно от такой формы
      // отказались для `anchore/*` — она пропускает апгрейд на одном из путей.
      expect(key(upload(), 'uses')).toMatch(pinnedOn('actions/upload-artifact'));
      expect(key(step('build', UPLOAD), 'uses')).toBe(key(ciStep('image', UPLOAD), 'uses'));
      expect(key(upload(), 'path')).toBe('${{ steps.scan.outputs.sarif }}');
      // Шаг ссылается на `steps.scan`, значит идентификатор обязан существовать.
      expect(key(scan(), 'id')).toBe('scan');
    },
  );

  /**
   * 🔴 Главный инвариант этого шага, и он не про наличие. `anchore/scan-action` выставляет
   * `sarif` только после успешной записи отчёта, а `path` у `actions/upload-artifact` (v4)
   * читается как `required: true` и на пустой строке падает с `Input required and not
   * supplied`. Шаг с одним `if: always()` краснел бы **именно при отказе сканера** — то
   * есть ровно в том случае, ради наблюдаемости которого заведён, — и блокировал бы
   * слияние. Поэтому проверяется и непустой выход в условии, и `continue-on-error`.
   */
  it.each([
    ['ci.yml', () => ciStep('image', UPLOAD)],
    ['deploy.yml', () => step('build', UPLOAD)],
  ] as Array<[string, () => Step]>)(
    'выгрузка отчёта не краснеет от отказа сканера на пути %s',
    (_file, upload) => {
      expect(stepCondition(upload())).toBe("always() && steps.scan.outputs.sarif != ''");
      expect(key(upload(), 'continue-on-error')).toBe('true');
    },
  );
});

/**
 * Первый настоящий тег (`v1.0.0`, 20.08.2026) показал, что путь «выкат по тегу» не работал
 * вовсе: `type=sha,prefix={{branch}}-` на теге подставлял пустую ветку, и сборка падала на
 * `invalid tag "ghcr.io/…/books:-9b9b4bc"`. Триггер по ветке сняли 17.08.2026 (LEGACY-241),
 * и с этого момента у выката не осталось ни одного рабочего пути — заметить это было нечем.
 *
 * 🔴 Проверяется не «строка есть», а **обеспеченность каждой ветви ссылки**: тег с префиксом
 * ветки разрешён только там, где ветка существует, и на всё остальное заведён свой тег.
 * Запрет на подстроку `{{branch}}` держался бы ровно до следующего шаблона.
 */
describe('выкат по тегу собирает образ с годным именем', () => {
  const metaTagLines = (): string[] => {
    const lines = step('build', '🏷️ Extract Metadata').lines;
    const at = lines.findIndex((line) => /^\s*tags:\s*\|\s*$/.test(line));
    if (at === -1) throw new Error('в шаге `🏷️ Extract Metadata` нет блока `tags: |`');
    return lines
      .slice(at + 1)
      .filter((line) => /^\s+type=/.test(line))
      .map((line) => line.trim());
  };

  it('шаблон с веткой в префиксе ограничен ссылкой-веткой', () => {
    const withBranch = metaTagLines().filter((line) => line.includes('{{branch}}'));

    expect(withBranch).not.toHaveLength(0);
    for (const line of withBranch) {
      expect(line).toContain("enable=${{ github.ref_type == 'branch' }}");
    }
  });

  it('на теге у образа остаётся тег по sha', () => {
    expect(metaTagLines()).toContain("type=sha,enable=${{ github.ref_type != 'branch' }}");
  });
});

/**
 * Гейт зелёного `ci.yml` на коммите тега.
 *
 * `ci.yml` висит на push в `main` и на pull request, на тег он не срабатывает вовсе. С `T207`
 * (14.12.2026) своих job'ов `test` и `e2e` у выката нет, и гейт — единственная проверка кода
 * на пути на прод: на теге и на ручном запуске (решение арбитра `T207`, по `github.sha` —
 * его собирает `build`). Пропускает гейт только осознанная галка `skip_tests`.
 *
 * 🔴 Проверяется и наличие job'ы, и то, что выкат от неё зависит. Job, на которую никто не
 * ссылается в `needs`, выполняется параллельно и ничего не задерживает: её отказ был бы
 * виден в интерфейсе и не мешал бы выкату дойти до сервера.
 */
describe('тег без зелёного CI до сервера не доходит', () => {
  /** Значение верхнеуровневого ключа job'ы: строки job'ы идут с отступом в четыре пробела. */
  const jobKey = (job: string, name: string): string => {
    const line = jobBody(job).find((l) => new RegExp(`^ {4}${name}:`).test(l));
    return orFail(line, `в job '${job}' нет ключа '${name}'`).trim();
  };

  it('job гейта существует и работает на теге и на ручном запуске без галки', () => {
    const gate = jobBody('ci_gate');

    expect(gate.length).toBeGreaterThan(0);
    expect(jobKey('ci_gate', 'if')).toBe(
      "if: ${{ (github.event_name == 'push' && github.ref_type == 'tag') || (github.event_name == 'workflow_dispatch' && github.event.inputs.skip_tests != 'true') }}",
    );
  });

  it('в deploy.yml нет job test и e2e: проверки не гоняются второй раз (T207)', () => {
    expect(() => jobBody('test')).toThrow();
    expect(() => jobBody('e2e')).toThrow();
  });

  /**
   * 🔴 Правилом, а не списком команд: проверка `scripts/ci.sh`, вернувшаяся в `deploy.yml`
   * любым job'ом или шагом, — это снова два расходящихся списка (`LEGACY-207`, `LEGACY-209`)
   * и повтор, снятый словом владельца. Единственное исключение — аудит зависимостей на день
   * выката (решение арбитра `T207 | LEGACY-450`): его результат зависит от даты, а не от SHA.
   */
  it('deploy.yml не зовёт ни yarn-скриптов, ни проверок ci.sh, кроме аудита на день выката', () => {
    const yarnCalls = DEPLOY_CODE.split(/\r?\n/)
      .filter((line) => /\byarn\b/.test(line))
      .map((line) => line.trim());
    expect(yarnCalls).toEqual([
      'cache: yarn',
      'run: yarn install --frozen-lockfile',
      'yarn audit:deps:self-test',
      'yarn audit:deps',
    ]);
    expect(DEPLOY_CODE).not.toMatch(/\b(promtool|amtool|jest|npx|bash -n)\b|scripts\/ci\.sh/);
    // Обход `yarn` (`node scripts/drift-check.mjs`): ни один файл, который зовёт `scripts/ci.sh`
    // сам или через скрипт `package.json`, в коде `deploy.yml` не упоминается.
    const pkg = (
      JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>;
      }
    ).scripts;
    const ciFiles = new Set([...CI_SH.matchAll(/scripts\/[\w./-]+/g)].map((m) => m[0]));
    for (const [, name] of CI_SH.matchAll(/\byarn\s+([\w:.-]+)/g)) {
      for (const m of (pkg[name] ?? '').matchAll(/scripts\/[\w./-]+/g)) ciFiles.add(m[0]);
    }
    expect(ciFiles.has('scripts/drift-check.mjs')).toBe(true);
    expect([...ciFiles].filter((file) => DEPLOY_CODE.includes(file))).toEqual([]);
    expect(jobKey('deploy', 'needs')).toContain('audit');
    expect(jobKey('deploy', 'if')).toContain("needs.audit.result == 'success'");
  });

  /**
   * 🔴 Тело гейта, а не только его `if:`. С `T207` это единственная проверка кода на пути
   * выката, и мутация внутри цикла ожидания (`conclusion` → `status`, снятый фильтр
   * `head_sha`, `exit 0` на красном) оставляла бы все кейсы зелёными, а прод — без проверки.
   */
  it('гейт засчитывает только успешный push-прогон ci.yml по этому SHA и краснеет иначе', () => {
    const body = runBody(
      step('ci_gate', '🔎 Wait for a successful ci.yml run on ${{ github.sha }}'),
    );

    expect(body).toContain('repos/$REPO/actions/runs?head_sha=$SHA');
    expect(jobBody('ci_gate').join('\n')).toMatch(/^\s+SHA: \$\{\{ github\.sha \}\}$/m);
    // Прогон `pull_request` проверял слияние с `main`, а не этот коммит.
    expect(body).toContain('select(.path == ".github/workflows/ci.yml" and .event == "push")');
    expect(body).toContain('select(.conclusion == "success")');
    // Единственный `exit 0` — после найденного успешного прогона; все остальные ветки —
    // отказ, и каждый называет причину строкой выше: без неё уведомление назовёт стадию наугад.
    const exits = body.match(/exit \d/g) ?? [];
    expect(exits.filter((e) => e === 'exit 0')).toHaveLength(1);
    expect(exits.filter((e) => e === 'exit 1')).toHaveLength(4);
    expect(body.indexOf('exit 0')).toBeGreaterThan(body.indexOf('if [ "$done_ok" -gt 0 ]'));
    const lines = body.split('\n').map((line) => line.trim());
    lines.forEach((line, i) => {
      if (line === 'exit 1')
        expect(lines[i - 1]).toMatch(/^echo "reason=[a-z-]+" >> "\$GITHUB_OUTPUT"$/);
    });
  });

  /**
   * Коммит, у которого push-прогона `ci.yml` не будет никогда (ветка вне `main`, тег на
   * среднем коммите пуша, прогоны удалены по сроку), отказывает через 5 минут на любом
   * событии, а не держит очередь `production-deploy` все 50: третий прогон в группе молча
   * снимает ожидающий тег (`LEGACY-249`). Длинное ожидание — только для идущего прогона.
   */
  it('гейт без единого прогона отказывает быстро и называет причину', () => {
    const wait = step('ci_gate', '🔎 Wait for a successful ci.yml run on ${{ github.sha }}');
    const body = runBody(wait);

    expect(body).toContain('no_run_deadline=$(( start + 5 * 60 ))');
    expect(body).toContain(
      'if [ "$total" -eq 0 ] && [ "$(date +%s)" -ge "$no_run_deadline" ]; then',
    );
    expect(body).toContain('echo "reason=no-run" >> "$GITHUB_OUTPUT"');
    // Отказ по этой причине — своя стадия в уведомлении.
    expect(runBody(step('notify', FAILED))).toContain('"${CI_GATE_REASON}" == "no-run"');
    // Причина не названа (сбой самого шага) — своя стадия, а не «ci.yml не зелёный».
    expect(runBody(step('notify', FAILED))).toContain('-z "${CI_GATE_REASON}"');
    // Сбой запроса к API — повтор, а не мгновенный отказ без причины.
    expect(body).toMatch(/if ! runs=\$\(gh api /);
    expect(body).not.toMatch(/\|\|\s*(true|:)|set \+e/);
  });

  it('выкат ждёт гейт', () => {
    expect(jobKey('deploy', 'needs')).toContain('ci_gate');
  });

  /**
   * 🔴 Перечисление допустимых состояний, а не исключение недопустимых. `!= 'failure'`
   * пропустил бы `cancelled`, а любое новое состояние job'ы по умолчанию считалось бы
   * разрешением — ошибка в сторону выката.
   */
  it('условие выката перечисляет допустимые состояния гейта', () => {
    const condition = jobKey('deploy', 'if');

    expect(condition).toContain("needs.ci_gate.result == 'success'");
    // `skipped` — разрешение только вместе с осознанной галкой (решение арбитра `T207`):
    // безусловное `|| skipped` пускало бы выкат при пропущенном по любой причине гейте.
    expect(condition).toContain(
      "(needs.ci_gate.result == 'skipped' && github.event.inputs.skip_tests == 'true')",
    );
    expect(condition.match(/needs\.ci_gate\.result == 'skipped'/g)).toHaveLength(1);
    expect(condition).not.toContain('needs.ci_gate.result != ');
  });
});

/**
 * Усиление конвейера выката (`LEGACY-458`, `LEGACY-467`).
 *
 * Оба репозитория публичные, а ключ деплоя даёт root на боевой машине (`LEGACY-464`).
 * Держится пять вещей: actions закреплены полным SHA (тег можно переставить); права токена
 * по умолчанию - только чтение; версия (вход `version` и имя тега) не подставляется в текст
 * shell и проверяется по виду; проверка ключа хоста не выключена литералом; откат сверяет
 * точку отката с ревизией этого прогона.
 *
 * Шаги версии, ревизии сервера, ключа хоста и проверка отката **исполняются** bash на плохом
 * и на чистом входе: проверка по тексту пропускала бы неверную ветку (`L-017`). Разбор - общий
 * для файла (`jobBody`, `steps`, `step`, `runBody`), второй копии нет.
 */
const WORKFLOW_FILES = readdirSync(WORKFLOWS_DIR).filter((name) => name.endsWith('.yml'));
const workflowCode = (file: string): string =>
  stripComments(readFileSync(join(WORKFLOWS_DIR, file), 'utf8'));
// `T223`: `runs-on` во всех формах записи. Однострочная `runs-on: x` - только часть: блочная
// (`runs-on:` и список или `group`/`labels` ниже), потоковая (`[a, b]`) и `${{ matrix.os }}`
// старой регуляркой не читались, и образ мог уйти с закреплённого незаметно.
// ⚠️ Копия в `books-front/__tests__/deploy-hardening.test.ts` (общих файлов между
// репозиториями нет, п.4 `CLAUDE.md`): меняешь разбор - меняй обе.
const runsOnValues = (text: string): string[] => {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  const clean = (v: string): string =>
    v
      .replace(/(^|\s)#.*$/, '')
      .trim()
      .replace(/^-\s*/, '')
      .replace(/^(?:labels|group):\s*/, '')
      .replace(/^(['"])(.*)\1$/, '$2');
  lines.forEach((line, i) => {
    const m = /^(\s*)['"]?runs-on['"]?\s*:\s*(.*)$/.exec(line);
    if (!m) return;
    const rest = clean(m[2]);
    if (rest) {
      out.push(rest);
      return;
    }
    const indent = m[1].length;
    const before = out.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      const at = lines[j].length - lines[j].trimStart().length;
      // YAML допускает элемент списка `- x` на отступе самого ключа.
      if (at < indent || (at === indent && !/^\s*- /.test(lines[j]))) break;
      const v = clean(lines[j]);
      if (v) out.push(v);
    }
    if (out.length === before) out.push('<empty block>');
  });
  return out;
};
/** Значения `runs-on`, отличные от закреплённого образа; пусто - всё на образе. */
const foreignImages = (text: string, image: string): string[] =>
  runsOnValues(text).filter((v) => v !== image);
const GITIGNORE = readFileSync(join(ROOT, '.gitignore'), 'utf8');

interface BashRun {
  code: number | null;
  out: string;
}

const bash = (script: string, env: Record<string, string>): BashRun => {
  const res = spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
};

/** Временный каталог на время одного прогона; путь отдаётся в форме, понятной bash. */
const withTempDir = <T>(prefix: string, fn: (dir: string) => T): T => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const bashPath = (path: string): string => path.replace(/\\/g, '/');

describe('LEGACY-458: конвейер выката усилен', () => {
  it('воркфлоу найдены', () => {
    expect(WORKFLOW_FILES).toEqual(
      expect.arrayContaining(['ci.yml', 'deploy.yml', 'deploy-queue-watchdog.yml']),
    );
  });

  it.each(WORKFLOW_FILES)(
    '%s: каждый action закреплён полным SHA с версией в комментарии',
    (file) => {
      const raw = readFileSync(join(WORKFLOWS_DIR, file), 'utf8');
      const uses = raw.split(/\r?\n/).filter((l) => /^\s*(-\s+)?uses:\s/.test(l));
      expect([file, uses.length > 0]).toEqual([file, true]);
      for (const line of uses) {
        expect(line).toMatch(/uses:\s+[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s+v\d/);
      }
    },
  );

  // Один action - один SHA во всех файлах: иначе на слиянии и на выкате идут разные версии.
  it('один и тот же action закреплён одним SHA во всех воркфлоу', () => {
    const pins = new Map<string, Set<string>>();
    for (const file of WORKFLOW_FILES) {
      for (const m of readFileSync(join(WORKFLOWS_DIR, file), 'utf8').matchAll(
        /uses:\s+([\w.-]+\/[\w./-]+)@([0-9a-f]{40})/g,
      )) {
        pins.set(m[1], (pins.get(m[1]) ?? new Set()).add(m[2]));
      }
    }
    expect(pins.size).toBeGreaterThan(0);
    for (const [action, shas] of pins) expect([action, shas.size]).toEqual([action, 1]);
  });

  it.each(['ci.yml', 'deploy.yml'])('%s: права по умолчанию - только чтение', (file) => {
    const top = workflowCode(file).match(/^permissions:\n((?: {2}\S.*\n)+)/m);
    expect(top).not.toBeNull();
    expect(top?.[1].trim()).toBe('contents: read');
  });

  // Запись одна на все воркфлоу - `packages: write` у `build`. Новое право на запись или
  // `write-all` где угодно краснеет здесь.
  it.each(WORKFLOW_FILES)('%s: права на запись только у публикации образа', (file) => {
    const code = workflowCode(file);
    expect([file, /write-all|read-all/.test(code)]).toEqual([file, false]);
    const writes = code
      .split('\n')
      .filter((line) => /^\s+[a-z-]+:\s*write\s*$/.test(line))
      .map((l) => l.trim());
    expect([file, writes]).toEqual([file, file === 'deploy.yml' ? ['packages: write'] : []]);
  });

  it('запись пакетов - у job build, чтение - у deploy', () => {
    expect(jobBody('build').join('\n')).toMatch(
      /permissions:\n\s+contents: read\n\s+packages: write/,
    );
    expect(jobBody('deploy').join('\n')).toMatch(
      /permissions:\n\s+contents: read\n\s+packages: read/,
    );
    expect(DEPLOY_CODE).not.toMatch(/id-token:|attestations:/);
  });

  // Имя тега и вход `version` - строки, которые задаёт человек. В текст shell они не
  // подставляются ни в одном шаге; проверку вида проходит только `steps.version.outputs.version`.
  it('ни вход version, ни имя ветки или тега не подставляются в текст shell', () => {
    // Текст `run:` берётся от самого ключа, а не через `runBody`: однострочный `run: cmd`
    // `runBody` не разбирает, и проверка молча прошла бы мимо него.
    const runText = (s: Step): string => {
      const at = s.lines.findIndex((line) => /^ {8}run:/.test(line));
      return at === -1 ? '' : s.lines.slice(at).join('\n');
    };
    const job = ['build', 'deploy', 'rollback', 'notify', 'ci_gate', 'audit'];
    for (const name of job) {
      for (const s of steps(jobBody(name))) {
        expect([
          name,
          s.name,
          /github\.(ref_name|head_ref|event\.inputs\.version)/.test(runText(s)),
        ]).toEqual([name, s.name, false]);
      }
    }
    expect(DEPLOY_CODE.match(/\$\{\{\s*github\.event\.inputs\.version\s*\}\}/g)).toHaveLength(1);
    expect(DEPLOY_CODE).toMatch(/INPUT_VERSION: \$\{\{ github\.event\.inputs\.version \}\}/);
  });

  describe('шаг версии на живом прогоне', () => {
    const script = (): string => runBody(step('build', '🔍 Extract Version'));

    const run = (refType: string, ref: string, input: string): BashRun & { output: string } =>
      withTempDir('version-step-', (dir) => {
        const output = join(dir, 'out');
        writeFileSync(output, '');
        const res = bash(script().split('${{ github.ref_type }}').join(refType), {
          GITHUB_REF: ref,
          INPUT_VERSION: input,
          GITHUB_OUTPUT: bashPath(output),
        });
        return { ...res, output: readFileSync(output, 'utf8') };
      });

    it.each([
      ['tag', 'refs/tags/v1.0.212', '', 'version=v1.0.212'],
      ['branch', 'refs/heads/main', 'v1.2.3-rc.1', 'version=v1.2.3-rc.1'],
    ])('чистый вход проходит: %s %s %s', (refType, ref, input, expected) => {
      const res = run(refType, ref, input);
      expect([res.code, res.output.trim()]).toEqual([0, expected]);
    });

    it.each([
      ['tag', 'refs/tags/v1$(id)', ''],
      ['tag', 'refs/tags/v1;id', ''],
      ['branch', 'refs/heads/main', 'v1"; id; "'],
      ['branch', 'refs/heads/main', 'v1 2'],
      ['branch', 'refs/heads/main', '--force'],
      ['branch', 'refs/heads/main', `v${'1'.repeat(128)}`],
    ])('плохой вход отказывает до записи выхода: %s %s %s', (refType, ref, input) => {
      const res = run(refType, ref, input);
      expect(res.code).toBe(1);
      expect(res.out).toContain('Version must match');
      expect(res.output).toBe('');
    });
  });

  // 🔴 LEGACY-474. `docker pull` на сервере минутами ничего не пишет в канал, а сеть раннера
  // рвёт TCP-соединение без трафика примерно через 4 минуты: `client_loop: send disconnect:
  // Broken pipe` в запусках 39585565018 и 39620937042, оба раза ~4,3 мин тишины после начала
  // `pull`. Keep-alive SSH шлёт пакет раз в 30 с - канал не простаивает. Каждый ssh-вызов
  // воркфлоу, а не только выкат: откат так же ходит на сервер.
  describe('keep-alive ssh', () => {
    it('каждый вызов ssh в deploy.yml держит канал ServerAliveInterval', () => {
      const calls = DEPLOY_CODE.split(/\r?\n/).filter((l) => /(^|[\s(|:$])ssh\s/.test(l));
      expect(calls.length).toBeGreaterThanOrEqual(3);
      for (const line of calls) {
        // Интервал заметно меньше ~4 мин простоя, после которых сеть раннера рвёт канал.
        const interval = Number(/-o ServerAliveInterval=(\d+)/.exec(line)?.[1] ?? NaN);
        expect([line.trim(), interval > 0 && interval <= 60]).toEqual([line.trim(), true]);
        expect([line.trim(), /-o ServerAliveCountMax=\d+/.test(line)]).toEqual([line.trim(), true]);
      }
    });
  });

  describe('ключ хоста', () => {
    const PIN = '🔐 Pin Server Host Key';

    // `T223`: выключенная проверка ключа хоста в любой записи - `=no`, `no` через пробел,
    // `off`/`false`, любой регистр, кавычки - и `UserKnownHostsFile=/dev/null`.
    const HOST_KEY_OFF =
      /StrictHostKeyChecking[\s=]+["']?(?:no|off|false)\b|UserKnownHostsFile[\s=]+["']?\/dev\/null/i;

    it.each([
      '-o StrictHostKeyChecking=no',
      '-o StrictHostKeyChecking no',
      '-o StrictHostKeyChecking="no"',
      '-o StrictHostKeyChecking=No',
      '-o StrictHostKeyChecking=off',
      '-o StrictHostKeyChecking=false',
      '-o UserKnownHostsFile=/dev/null',
      '-oStrictHostKeyChecking=no',
      '-o StrictHostKeyChecking = no',
      '-o UserKnownHostsFile="/dev/null"',
    ])('HOST_KEY_OFF ловит %s (T223)', (opt) => {
      expect(HOST_KEY_OFF.test(`ssh ${opt} deploy@host`)).toBe(true);
    });

    it.each([
      '-o StrictHostKeyChecking=accept-new',
      '-o StrictHostKeyChecking=yes',
      '-o StrictHostKeyChecking=$HOST_KEY_CHECK',
      '-o UserKnownHostsFile=~/.ssh/known_hosts',
    ])('HOST_KEY_OFF пропускает %s (T223)', (opt) => {
      expect(HOST_KEY_OFF.test(`ssh ${opt} deploy@host`)).toBe(false);
    });

    it('литерала StrictHostKeyChecking=no нет ни в одном воркфлоу', () => {
      for (const file of WORKFLOW_FILES) {
        expect([file, HOST_KEY_OFF.test(workflowCode(file))]).toEqual([file, false]);
      }
      expect(DEPLOY_CODE.match(/StrictHostKeyChecking=\$HOST_KEY_CHECK/g)).toHaveLength(3);
    });

    // `T223` (`LEGACY-458`): ручные утилиты в `scripts/` ходят на тот же сервер - и у них
    // проверка ключа не выключается (`accept-new` принимает только первый ключ хоста).
    it('выключенной проверки ключа хоста нет и в утилитах scripts/', () => {
      const scriptsDir = join(ROOT, 'scripts');
      const offenders = (readdirSync(scriptsDir, { recursive: true }) as string[])
        .filter((name) => lstatSync(join(scriptsDir, name)).isFile())
        .filter((name) =>
          HOST_KEY_OFF.test(
            readFileSync(join(scriptsDir, name), 'utf8')
              .split(/\r?\n/)
              .filter((line) => !/^\s*(#|\/\/)/.test(line))
              .join('\n'),
          ),
        );
      expect(offenders).toEqual([]);
      expect(
        readFileSync(join(scriptsDir, 'test_ssh_connection.sh'), 'utf8').match(
          /StrictHostKeyChecking=accept-new/g,
        ),
      ).toHaveLength(4);
    });

    // Без шага в job `rollback` `HOST_KEY_CHECK` пуста, `ssh -o StrictHostKeyChecking=`
    // падает, и откат не стартует ровно тогда, когда нужен. Вызов ищется по всем строкам
    // шага, а не по разобранному `run:`: однострочный `run: ssh ...` тоже считается.
    it.each(['deploy', 'rollback'])('в job %s ключ задаётся до первого ssh', (job) => {
      const all = steps(jobBody(job));
      const pin = all.findIndex((s) => s.name === PIN);
      const firstSsh = all.findIndex((s) => /(^|[\s(|:])ssh\s/m.test(s.lines.join('\n')));
      expect(pin).toBeGreaterThan(-1);
      expect(firstSsh).toBeGreaterThan(pin);
    });

    it.each(['deploy', 'rollback'])(
      'в job %s: переменная - строгая проверка, нет - прежнее поведение и предупреждение',
      (job) => {
        const script = runBody(step(job, PIN));
        withTempDir('pin-', (home) => {
          const env = join(home, 'env');
          writeFileSync(env, '');
          const strict = bash(script, {
            HOME: bashPath(home),
            GITHUB_ENV: bashPath(env),
            // Перевод строки Windows: ключ с хвостовым `\r` не совпал бы ни с одним хостом.
            KNOWN_HOSTS: 'host ssh-ed25519 AAAA\r\nhost2 ssh-ed25519 BBBB\r',
          });
          expect(strict.code).toBe(0);
          expect(readFileSync(env, 'utf8').trim()).toBe('HOST_KEY_CHECK=yes');
          const known = readFileSync(join(home, '.ssh', 'known_hosts'), 'utf8');
          expect(known).toBe('host ssh-ed25519 AAAA\nhost2 ssh-ed25519 BBBB\n');

          writeFileSync(env, '');
          const loose = bash(script, {
            HOME: bashPath(home),
            GITHUB_ENV: bashPath(env),
            KNOWN_HOSTS: '',
          });
          expect(loose.code).toBe(0);
          expect(readFileSync(env, 'utf8').trim()).toBe('HOST_KEY_CHECK=no');
          expect(loose.out).toContain('::warning::DEPLOY_KNOWN_HOSTS is not set');
        });
      },
    );

    it('переменная приходит через env, а не подстановкой в текст', () => {
      expect(DEPLOY_CODE.match(/\$\{\{\s*vars\.DEPLOY_KNOWN_HOSTS/g)).toHaveLength(2);
      expect(DEPLOY_CODE.match(/KNOWN_HOSTS: \$\{\{ vars\.DEPLOY_KNOWN_HOSTS \}\}/g)).toHaveLength(
        2,
      );
    });

    // `T233` (решение арбитра `T233 | LEGACY-458`): шаг написан дважды - в `deploy`
    // и в `rollback`. Поведение каждой копии проверено выше прогоном bash, здесь держится,
    // что копии не разойдутся: правка одной без другой (тело, `env`, `if:`,
    // `continue-on-error`, `shell:`) ослабила бы ключ хоста в откате. Сравнивается весь шаг,
    // кроме `id:`: его носит только копия отката, на нём стоит условие шага отката.
    it('копии шага в deploy и rollback совпадают целиком, кроме id', () => {
      const body = (s: Step): string[] =>
        s.lines.slice(1).filter((line) => /^ {8}/.test(line) && !/^ {8}id:/.test(line));
      const deploy = step('deploy', PIN);
      const rollback = step('rollback', PIN);
      expect(runBody(deploy)).not.toBe('');
      expect(body(deploy)).toContain('          KNOWN_HOSTS: ${{ vars.DEPLOY_KNOWN_HOSTS }}');
      expect(body(rollback)).toEqual(body(deploy));
    });
  });
});

describe('LEGACY-467: откат идёт только по точке отката этого выката', () => {
  const RECORD = '↩️ Record previous server revision';
  const PREV = 'a'.repeat(40);
  const OTHER = 'b'.repeat(40);

  // Ревизия снимается ДО отметки: шаг только читает, и его отказ не должен вооружать откат
  // (`LEGACY-227`).
  it('ревизия сервера снимается до отметки server_stage и отдаётся откату', () => {
    const record = indexOfStep('deploy', RECORD);
    expect(indexOfStep('deploy', '📍 Mark server stage reached')).toBe(record + 1);
    expect(indexOfStep('deploy', '🚀 Deploy to Server')).toBe(record + 2);
    expect(jobBody('deploy').join('\n')).toContain(
      'previous_sha: ${{ steps.previous_revision.outputs.sha }}',
    );
    expect(jobBody('rollback').join('\n')).toContain('needs.deploy.outputs.previous_sha');
  });

  describe('шаг ревизии на живом прогоне', () => {
    // `ssh` подменяется функцией: она отвечает тем, что вернул бы сервер.
    const run = (answer: string): BashRun & { output: string } =>
      withTempDir('record-', (dir) => {
        const output = join(dir, 'out');
        writeFileSync(output, '');
        const shim = `ssh() { printf '%s' "$SERVER_ANSWER"; }\n`;
        // Подстановки Actions (`${{ env.DEPLOY_USER }}@${{ vars.PRODUCTION_SERVER }}`) делает
        // GitHub до shell; здесь их заменяет условный адрес, иначе bash падает на `${{`.
        const script = runBody(step('deploy', RECORD)).replace(/\$\{\{[^}]*\}\}/g, 'host');
        const res = bash(shim + script, {
          SERVER_ANSWER: answer,
          GITHUB_OUTPUT: bashPath(output),
          HOST_KEY_CHECK: 'yes',
        });
        return { ...res, output: readFileSync(output, 'utf8') };
      });

    it.each([
      ['чистый ответ', PREV],
      // Баннер или `echo` из профиля пользователя на сервере идут в stdout раньше ревизии.
      ['ответ с баннером', `Welcome to prod\n${PREV}`],
    ])('%s - ревизия уходит в выход шага', (_case, answer) => {
      const res = run(answer);
      expect([res.code, res.output.trim()]).toEqual([0, `sha=${PREV}`]);
    });

    it.each([
      ['пустой ответ', ''],
      ['не репозиторий', 'fatal: not a git repository'],
      ['короткий sha', 'abc1234'],
    ])('%s - отказ до отметки, выход пуст', (_case, answer) => {
      const res = run(answer);
      expect(res.code).toBe(1);
      expect(res.output).toBe('');
    });
  });
  // Ревизия читается дважды: шагом выше (в откат) и в heredoc выката (в `.rollback_info`
  // через `save_current_state`). Heredoc обязан сверить их и отказать до stash.
  describe('heredoc выката сверяет свою ревизию с записанной', () => {
    const RECORDED = '${{ steps.previous_revision.outputs.sha }}';

    /** Кусок heredoc от снятия ревизии до конца сверки - в настоящем git-репозитории. */
    const run = (recorded: string): BashRun => {
      const lines = runBody(step('deploy', '🚀 Deploy to Server')).split('\n');
      const from = lines.findIndex((l) => l.includes('DEPLOY_PREVIOUS_SHA=$(git rev-parse HEAD'));
      const check = lines.findIndex(
        (l, i) => i > from && l.includes(`"$DEPLOY_PREVIOUS_SHA" != "${RECORDED}"`),
      );
      const fi = lines.findIndex((l, i) => i > check && l.trim() === 'fi');
      const stash = lines.findIndex((l) => /git stash --include-untracked/.test(l));
      expect([from > -1, check > from, fi > check, stash > fi]).toEqual([true, true, true, true]);
      const snippet = lines
        .slice(from, fi + 1)
        .join('\n')
        .split(RECORDED)
        .join(recorded);
      return withTempDir('prev-sha-', (dir) =>
        bash(
          [
            `cd '${bashPath(dir)}'`,
            'git init -q .',
            'git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init',
            snippet,
            'echo PASSED',
          ].join('\n'),
          {},
        ),
      );
    };

    it('та же ревизия - выкат идёт дальше', () => {
      const res = run('$(git rev-parse HEAD)');
      expect([res.code, res.out.includes('PASSED')]).toEqual([0, true]);
    });

    it('другая ревизия - отказ до stash', () => {
      const res = run(PREV);
      expect(res.code).toBe(1);
      expect(res.out).toContain('differs from the recorded one');
      expect(res.out).not.toContain('PASSED');
    });
  });

  describe('проверка точки отката на живом прогоне', () => {
    const remote = (): string => {
      const lines = runBody(step('rollback', '⏪ Rollback Deployment')).split('\n');
      const open = lines.findIndex((line) => /<< 'EOF'\s*$/.test(line));
      const close = lines.findIndex((line, i) => i > open && line.trim() === 'EOF');
      expect([open > -1, close > open]).toEqual([true, true]);
      return lines.slice(open + 1, close).join('\n');
    };

    // `jq` на боевой машине есть (им пользуется `deploy_production.sh`), на раннере тестов -
    // не обязательно. Подмена отвечает ровно на вызов из шага, сам вызов сверяется строкой ниже.
    const JQ_SHIM = [
      'jq() {',
      '  if [[ "$1" == "-e" && "$2" == "." ]]; then',
      '    node -e "JSON.parse(require(\'fs\').readFileSync(process.argv[1],\'utf8\'))" "$3"',
      '    return',
      '  fi',
      '  [[ "$1" == "-r" && "$2" == ".commit // empty" ]] || { echo "unexpected jq call: $*"; return 2; }',
      '  node -e "const v=JSON.parse(require(\'fs\').readFileSync(process.argv[1],\'utf8\')).commit; if (v) console.log(v)" "$3"',
      '}',
    ].join('\n');

    const run = (prev: string, rollbackInfo: string | null): BashRun =>
      withTempDir('rollback-', (dir) => {
        mkdirSync(join(dir, 'scripts'));
        writeFileSync(
          join(dir, 'scripts', 'deploy_production.sh'),
          '#!/bin/bash\necho ROLLED_BACK\n',
          {
            mode: 0o755,
          },
        );
        if (rollbackInfo !== null) writeFileSync(join(dir, '.rollback_info'), rollbackInfo);
        const body = remote()
          .split('${{ needs.deploy.outputs.previous_sha }}')
          .join(prev)
          .split('cd /opt/books/app/src')
          .join(`cd '${bashPath(dir)}'`);
        return bash(`${JQ_SHIM}\n${body}`, {});
      });

    it('вызов jq в шаге - ровно тот, на который отвечает подмена', () => {
      expect(remote()).toContain("ROLLBACK_COMMIT=$(jq -r '.commit // empty' .rollback_info)");
      expect(remote()).toContain('if ! jq -e . .rollback_info >/dev/null 2>&1; then');
    });

    it('точка отката этого выката - откат идёт', () => {
      const res = run(PREV, JSON.stringify({ commit: PREV }));
      expect([res.code, res.out.includes('ROLLED_BACK')]).toEqual([0, true]);
    });

    it.each([
      ['ревизия прогона неизвестна', '', JSON.stringify({ commit: '' })],
      ['ревизия прогона не sha', 'main', JSON.stringify({ commit: 'main' })],
      ['файла точки отката нет', PREV, null],
      ['файл от прошлого выката', PREV, JSON.stringify({ commit: OTHER })],
      ['в файле нет commit', PREV, JSON.stringify({ image_id: 'x' })],
      ['файл обрезан, не JSON', PREV, '{"commit": "aaa'],
    ])('%s - отказ красным, скрипт отката не зовётся', (_case, prev, info) => {
      const res = run(prev, info);
      expect(res.code).toBe(1);
      expect(res.out).not.toContain('ROLLED_BACK');
      expect(res.out).toContain('refusing to roll back');
    });

    it('в откате нет глушения ошибок', () => {
      expect(jobBody('rollback').join('\n')).not.toMatch(/\|\| true|continue-on-error/);
    });
  });

  // Живой прогон на настоящем git: исключение пишется до stash и держит файлы на месте
  // независимо от `.gitignore` ревизии - в репозитории ниже `.gitignore` нет вовсе, как
  // на сервере после отката на ревизию старше `T125`.
  it('stash выката не прячет точку отката на дереве со старым .gitignore', () => {
    const body = runBody(step('deploy', '🚀 Deploy to Server')).split('\n');
    const exclude = (file: string): number =>
      body.findIndex(
        (line) =>
          line.trim() ===
          `grep -qxF ${file} .git/info/exclude 2>/dev/null || echo ${file} >> .git/info/exclude`,
      );
    const first = exclude('/.rollback_info');
    const second = exclude('/.deployment_state');
    const stash = body.findIndex((line) => /git stash --include-untracked/.test(line));
    expect([first > -1, second > -1, stash > Math.max(first, second)]).toEqual([true, true, true]);
    const snippet = [body[first], body[second], body[stash]].join('\n');

    withTempDir('stash-', (dir) => {
      const repo = bashPath(dir);
      const setup = [
        `cd '${repo}'`,
        'git init -q .',
        'git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init',
        'echo \'{"commit":"x"}\' > .rollback_info',
        'echo state > .deployment_state',
        'echo junk > untracked.txt',
      ].join('\n');
      const res = bash(`${setup}\n${snippet}\n${snippet}\ncat .git/info/exclude`, {});
      expect(res.code).toBe(0);
      expect(readFileSync(join(dir, '.rollback_info'), 'utf8')).toContain('"commit"');
      expect(readFileSync(join(dir, '.deployment_state'), 'utf8')).toContain('state');
      // Остальное по-прежнему уходит в stash, а повторный прогон не плодит строки исключения.
      expect(() => readFileSync(join(dir, 'untracked.txt'))).toThrow();
      const excluded = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8');
      expect(excluded.match(/^\/\.rollback_info$/gm)).toHaveLength(1);
      expect(excluded.match(/^\/\.deployment_state$/gm)).toHaveLength(1);
    });
  });

  it('файлы выката не попадают под git stash --include-untracked', () => {
    expect(GITIGNORE).toMatch(/^\/\.rollback_info$/m);
    expect(GITIGNORE).toMatch(/^\/\.deployment_state$/m);
  });
});

// 🔴 LEGACY-474 (решение арбитра T137). Обрыв ssh после подъёма нового контейнера роняет
// job `deploy`, и откат переливал исправный прод на прошлую версию. Перед откатом прод
// спрашивается снаружи: откат пропускается только при коде ssh 255 шага выката (обрыв канала),
// живой выкаченной версии и readiness `up`. Отказ самого `deploy_production.sh` (любой другой
// код) и красный дым после успешного шага выката - откат (решения арбитра T137).
describe('LEGACY-474: откат не трогает выкат, который уже живёт', () => {
  const PIN = '🔐 Pin Server Host Key';
  const PROBE = '🩺 Probe Deployed Revision';
  const ROLLBACK = '⏪ Rollback Deployment';
  const VERSION = 'v1.0.300';

  /** Строки блока `outputs:` job'а - значение должно стоять именно там, а не где-то в job. */
  const jobOutputs = (job: string): string[] => {
    const body = jobBody(job);
    const at = body.findIndex((line) => /^ {4}outputs:\s*$/.test(line));
    if (at === -1) throw new Error(`у job \`${job}\` нет блока outputs`);
    const rest = body.slice(at + 1);
    const end = rest.findIndex((line) => !/^ {6}\S/.test(line));
    return (end === -1 ? rest : rest.slice(0, end)).map((line) => line.trim());
  };

  it('проба стоит между ключом хоста и откатом и получает версию и исход шага выката', () => {
    const pin = indexOfStep('rollback', PIN);
    expect(indexOfStep('rollback', PROBE)).toBe(pin + 1);
    expect(indexOfStep('rollback', ROLLBACK)).toBe(pin + 2);
    const outputs = jobOutputs('deploy');
    expect(outputs).toContain('version: ${{ needs.build.outputs.version }}');
    expect(outputs).toContain('deploy_ssh_rc: ${{ steps.deploy_server.outputs.ssh_rc }}');
    expect(step('deploy', '🚀 Deploy to Server').lines.join('\n')).toMatch(
      /^ {8}id: deploy_server$/m,
    );
    const probe = step('rollback', PROBE).lines.join('\n');
    expect(probe).toContain('EXPECTED_VERSION: ${{ needs.deploy.outputs.version }}');
    expect(probe).toContain('DEPLOY_SSH_RC: ${{ needs.deploy.outputs.deploy_ssh_rc }}');
    expect(probe).toContain('PROBE_DOMAIN: ${{ vars.PRODUCTION_DOMAIN }}');
  });

  it('откат пропускается только по явному yes пробы, отказ пробы откат не снимает', () => {
    expect(stepCondition(step('rollback', ROLLBACK))).toBe(
      "${{ !cancelled() && steps.pin_host_key.outcome == 'success' && steps.live.outputs.deployed_live != 'yes' }}",
    );
    expect(step('rollback', PIN).lines.join('\n')).toMatch(/^ {8}id: pin_host_key$/m);
    expect(step('rollback', PROBE).lines.join('\n')).toMatch(/^ {8}id: live$/m);
  });

  it('проба ходит снаружи по https, без ssh, и не глушит ошибки', () => {
    const body = runBody(step('rollback', PROBE));
    expect(body).not.toMatch(/(^|[\s(|:$])ssh\s/m);
    expect(body).not.toMatch(/\|\| true|continue-on-error/);
    // `run:` без `shell:` - это `bash -e` без pipefail; проба включает его сама.
    expect(body.split('\n').some((line) => line.trim() === 'set -o pipefail')).toBe(true);
  });

  // Проба и проверки job `deploy` читают один и тот же ответ health. Разъедутся - проба
  // вечно ответит `no`, и откат снова перельёт исправный прод (архитектурное ревью T137).
  it('проба читает те же адреса и поля health, что Health Check и Verify Deployment', () => {
    const probe = runBody(step('rollback', PROBE));
    const verify = runBody(step('deploy', '📊 Verify Deployment'));
    const health = runBody(step('deploy', '🏥 Health Check'));
    const version = `/api/health/liveness" | jq -r '.version`;
    const status = `/api/health/readiness" | jq -r '.status`;
    expect([probe.includes(version), verify.includes(version)]).toEqual([true, true]);
    expect([probe.includes(status), health.includes(status)]).toEqual([true, true]);
  });

  // Код ssh перехватывается вне heredoc: шаг уходит с ним же (красный остаётся красным),
  // а в выход шага пишется то, что прочтёт проба.
  it.each(['0', '1', '255'])('шаг выката выходит с кодом ssh %s и отдаёт его в выход', (rc) => {
    const res = withTempDir('ssh-rc-', (dir) => {
      const output = join(dir, 'out');
      writeFileSync(output, '');
      const shim = 'ssh() { cat > /dev/null; return "$SSH_RC"; }\n';
      // Actions снимает отступ блока `run: |`; без этого bash не узнает терминатор heredoc.
      const script = runBody(step('deploy', '🚀 Deploy to Server'))
        .split('\n')
        .map((line) => line.replace(/^ {10}/, ''))
        .join('\n')
        .replace(/\$\{\{[^}]*\}\}/g, 'host');
      const run = bash(shim + script, { SSH_RC: rc, GITHUB_OUTPUT: bashPath(output) });
      return { ...run, output: readFileSync(output, 'utf8') };
    });
    expect([res.code, res.output.trim()]).toEqual([Number(rc), `ssh_rc=${rc}`]);
  });

  describe('проба на живом прогоне', () => {
    // `curl` отвечает телом из переменной или кодом 22 (как `-f` на ошибке HTTP). Ответы
    // liveness задаются списком через `|`: n-й вызов получает n-й элемент, последний
    // повторяется. Счётчик - в файле: `curl` зовётся в подоболочке `$(...)`.
    // `jq` - через node: на раннере тестов его может не быть; пустой вход, как у настоящего jq, - пустой вывод и код 0.
    const SHIMS = String.raw`
curl() {
  local url="${'$'}{*: -1}"
  case "$url" in
    "https://$PROBE_DOMAIN/api/health/liveness")
      local n
      n=$(( $(cat "$CALLS") + 1 ))
      echo "$n" > "$CALLS"
      local all
      IFS='|' read -ra all <<< "$LIVE|"
      (( ${'$'}{#all[@]} > 0 )) || return 22
      local i=$(( n - 1 ))
      if (( i >= ${'$'}{#all[@]} )); then i=$(( ${'$'}{#all[@]} - 1 )); fi
      [[ -n "${'$'}{all[$i]}" ]] || return 22
      printf '%s' "${'$'}{all[$i]}" ;;
    "https://$PROBE_DOMAIN/api/health/readiness")
      [[ -n "$READY" ]] || return 22
      printf '%s' "$READY" ;;
    *) echo "unexpected curl: $url" >&2; return 2 ;;
  esac
}
jq() {
  case "$1 $2" in
    "-r .version // empty" | "-r .status // empty") ;;
    *) echo "unexpected jq call: $*"; return 2 ;;
  esac
  node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{if(!d.trim())return;let v;try{v=JSON.parse(d)}catch{process.exit(5)}const k=process.argv[1].slice(1).split(" ")[0];if(v[k]!=null&&v[k]!=="")console.log(v[k])})' "$2"
}
sleep() { :; }
`;

    interface Probe {
      sshRc?: string;
      expected?: string;
      domain?: string;
      live: string;
      ready: string;
    }

    const run = (p: Probe): BashRun & { output: string; summary: string; calls: number } =>
      withTempDir('probe-', (dir) => {
        const output = join(dir, 'out');
        const summary = join(dir, 'summary');
        const calls = join(dir, 'calls');
        writeFileSync(output, '');
        writeFileSync(summary, '');
        writeFileSync(calls, '0');
        const script = runBody(step('rollback', PROBE));
        const res = bash(`${SHIMS}\n${script}`, {
          DEPLOY_SSH_RC: p.sshRc ?? '255',
          EXPECTED_VERSION: p.expected ?? VERSION,
          PROBE_DOMAIN: p.domain ?? 'example.test',
          LIVE: p.live,
          READY: p.ready,
          CALLS: bashPath(calls),
          GITHUB_OUTPUT: bashPath(output),
          GITHUB_STEP_SUMMARY: bashPath(summary),
        });
        return {
          ...res,
          output: readFileSync(output, 'utf8'),
          summary: readFileSync(summary, 'utf8'),
          calls: Number(readFileSync(calls, 'utf8').trim()),
        };
      });

    const up = JSON.stringify({ status: 'up' });
    const live = JSON.stringify({ version: VERSION });

    it('обрыв ssh, выкаченная версия живёт и готова - откат пропускается', () => {
      const res = run({ live, ready: up });
      expect([res.code, res.output.trim()]).toEqual([0, 'deployed_live=yes']);
      expect(res.out).toContain('rollback skipped');
      expect(res.summary).toContain('Rollback skipped');
      expect(res.calls).toBe(1);
    });

    it('контейнер поднялся не с первой попытки - откат пропускается', () => {
      const res = run({ live: `|${JSON.stringify({ version: 'v1.0.299' })}|${live}`, ready: up });
      expect([res.code, res.output.trim()]).toEqual([0, 'deployed_live=yes']);
      expect(res.calls).toBe(3);
    });

    it.each<[string, Probe]>([
      ['шаг выката прошёл, упал дым после него', { sshRc: '0', live, ready: up }],
      ['скрипт выката на сервере отказал сам', { sshRc: '1', live, ready: up }],
      ['шаг выката не дошёл до ssh, кода нет', { sshRc: '', live, ready: up }],
      ['домен прода не задан', { domain: '', live, ready: up }],
      ['версия прогона неизвестна', { expected: '', live, ready: up }],
      [
        'версия прогона unknown',
        { expected: 'unknown', live: JSON.stringify({ version: 'unknown' }), ready: up },
      ],
    ])('%s - откат идёт без опроса прода', (_case, probe) => {
      const res = run(probe);
      expect([res.code, res.output.trim()]).toEqual([0, 'deployed_live=no']);
      expect(res.out).toContain('rolling back');
      expect(res.calls).toBe(0);
      expect(res.summary).toBe('');
    });

    it.each([
      ['чужая версия', JSON.stringify({ version: 'v1.0.299' }), up],
      ['версия unknown', JSON.stringify({ version: 'unknown' }), up],
      ['версии в ответе нет', JSON.stringify({}), up],
      ['liveness не отвечает', '', up],
      ['liveness оборван посреди JSON', '{"version": "v1.0', up],
      ['readiness down', live, JSON.stringify({ status: 'down' })],
      ['readiness не отвечает', live, ''],
    ])('%s - откат идёт после всех попыток', (_case, liveBody, ready) => {
      const res = run({ live: liveBody, ready });
      expect([res.code, res.output.trim()]).toEqual([0, 'deployed_live=no']);
      expect(res.out).toContain('rolling back');
      expect(res.out).toContain('Attempt 12/12');
      expect(res.calls).toBe(12);
      expect(res.summary).toBe('');
    });
  });
});

// 🔴 LEGACY-476 (решение арбитра T137). `ubuntu-latest` сменил образ между двумя прогонами
// и уронил CI фронта. Все job бэкенда - на одном явном образе: проверки `ci.yml` и
// `deploy.yml` обязаны идти в одном окружении (`LEGACY-207`, `LEGACY-209`).
// `T233` (решение арбитра `T233 | LEGACY-476`): с `ubuntu-22.04`, старейшего поддерживаемого
// образа, на `ubuntu-24.04`, как фронт: при выводе 22.04 встали бы все job, включая выкат.
describe('LEGACY-476: образ раннера закреплён одним значением', () => {
  it('все job всех workflow бэкенда идут на ubuntu-24.04', () => {
    expect(
      WORKFLOW_FILES.flatMap((file) => runsOnValues(workflowCode(file))).length,
    ).toBeGreaterThan(0);
    expect(
      WORKFLOW_FILES.flatMap((file) =>
        foreignImages(workflowCode(file), 'ubuntu-24.04').map((v) => `${file}: ${v}`),
      ),
    ).toEqual([]);
  });

  it.each([
    ['блочный список', 'runs-on:\n      - ubuntu-latest\n', ['ubuntu-latest']],
    [
      'group и labels',
      'runs-on:\n      group: big\n      labels: ubuntu-latest\n',
      ['big', 'ubuntu-latest'],
    ],
    ['потоковый список', 'runs-on: [ubuntu-24.04, self-hosted]\n', ['[ubuntu-24.04, self-hosted]']],
    ['matrix', 'runs-on: ${{ matrix.os }}\n', ['${{ matrix.os }}']],
    ['ключ в кавычках', '"runs-on": ubuntu-latest\n', ['ubuntu-latest']],
    ['пробел перед двоеточием', 'runs-on : ubuntu-latest\n', ['ubuntu-latest']],
    ['пустой блок', 'runs-on:\n  b:\n', ['<empty block>']],
  ])('сторож видит чужой образ: %s (T223)', (_name, tail, foreign) => {
    expect(foreignImages(`jobs:\n  a:\n    ${tail}`, 'ubuntu-24.04')).toEqual(foreign);
  });

  it.each([
    ['строка с комментарием', 'runs-on: ubuntu-24.04 # образ\n'],
    ['в кавычках', "runs-on: 'ubuntu-24.04'\n"],
    ['блочный список', 'runs-on:\n      - ubuntu-24.04\n'],
    ['список на отступе ключа', 'runs-on:\n    - ubuntu-24.04\n'],
  ])('закреплённый образ проходит: %s (T223)', (_name, tail) => {
    expect(runsOnValues(`jobs:\n  a:\n    ${tail}`)).toEqual(['ubuntu-24.04']);
  });
});

// `LEGACY-458` (`T223`): actions закреплены по SHA (`T125`), без обновлятеля закреплённые
// версии стареют. Файл обновлятеля держится здесь: его удаление иначе ничего не краснит.
describe('LEGACY-458: dependabot обновляет github-actions', () => {
  it('.github/dependabot.yml ведёт экосистему github-actions', () => {
    const text = readFileSync(join(ROOT, '.github', 'dependabot.yml'), 'utf8').replace(
      /\r\n/g,
      '\n',
    );
    expect(text).toMatch(/^version: 2$/m);
    expect(text).toMatch(/^\s+- package-ecosystem: github-actions$/m);
    expect(text).toMatch(/^\s+directory: \/$/m);
    expect(text).toMatch(/^\s+interval: (daily|weekly)$/m);
  });
});
