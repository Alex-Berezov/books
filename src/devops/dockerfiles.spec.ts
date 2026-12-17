import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Строки комментариев Dockerfile выбрасываются перед любой сверкой с командами.
 * Без этого ожидание удовлетворяется абзацем комментария над командой и не краснеет
 * при вырезанной команде - ровно так первая версия тестов `LEGACY-100` и пропустила
 * два блокера.
 */
function stripComments(dockerfile: string): string {
  return dockerfile
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

describe('DevOps: Docker artifacts', () => {
  const root = join(__dirname, '..', '..');

  /**
   * Одна версия Node на всех путях: образ (`Dockerfile`), все workflow (`ci.yml`, выкат по тегу
   * `deploy.yml` и любые другие) и devcontainer. С `T207` (14.12.2026) тестов в `deploy.yml` нет, Node там ставит
   * один job `audit` (аудит на день выката, решение арбитра `T207 | LEGACY-450`); число шагов
   * закреплено, чтобы новый `setup-node` не прошёл мимо сверки. Шаг, поднятый только в одном месте,
   * отправляет на прод образ, проверенный другой версией (`LEGACY-078`, `LEGACY-207`), а сверки
   * версий до 29.11.2026 не было - переход на Node 24 держался только на глазах ревьюера.
   */
  it('Dockerfile, ci.yml and the devcontainer use one Node version (deploy.yml: job audit only)', () => {
    // Строки-комментарии YAML выбрасываются, как и у Dockerfile: `# node-version: 22` не шаг.
    const read = (...path: string[]) => stripComments(readFileSync(join(root, ...path), 'utf8'));
    const workflows = readdirSync(join(root, '.github', 'workflows')).filter((f) =>
      /\.ya?ml$/.test(f),
    );
    // Каждая стадия, каким бы `FROM` она ни была записана (`--platform=`, реестр, без `AS`).
    const images = [...read('Dockerfile').matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)/gm)].map(
      (m) => m[1],
    );
    // Версия только числом: файл версии, выражение (`${{ matrix.node }}`) и алиас (`lts/*`,
    // `latest`) сверку обходят. Значение берётся целиком до конца строки.
    const setupValues = (name: string) =>
      [...read('.github', 'workflows', name).matchAll(/node-version(-file)?:[ \t]*(.*)$/gm)].map(
        (m) => (m[1] ? `file:${m[2]}` : m[2].trim()),
      );
    const majors = (name: string) =>
      setupValues(name).map(
        (v) => /^['"]?(\d+)(?:\.\d+)*['"]?$/.exec(v)?.[1] ?? `not a number: ${v}`,
      );
    const devcontainer = [
      ...read('.devcontainer', 'docker-compose.devcontainer.yml').matchAll(
        /javascript-node:(\d+)/g,
      ),
    ].map((m) => m[1]);

    expect(images).toEqual(['node:24-alpine', 'node:24-alpine']);
    expect(majors('ci.yml')).toHaveLength(2);
    expect(majors('deploy.yml')).toHaveLength(1);
    expect(devcontainer).toHaveLength(1);
    const versions = new Set([
      ...images.map((image) => /^node:(\d+)/.exec(image)?.[1]),
      ...workflows.flatMap(majors),
      ...devcontainer,
    ]);
    expect([...versions]).toEqual(['24']);
  });

  /**
   * Проверка `engines` включена (`books/.yarnrc`, `ignore-engines false`, с 29.11.2026). Обход
   * прячет несовпадение версии Node на машине, в образе и в CI, и сверка версий выше его не видит.
   * В `.yarnrc` ровно одна строка `ignore-engines` со значением `false`: yarn 1 берёт последнюю,
   * и вторая строка `ignore-engines "true"` перебила бы первую. Флаг `--ignore-engines`
   * и переменная `YARN_IGNORE_ENGINES` в командах установки - тот же обход другим путём.
   */
  it('the engines check is on: .yarnrc says false once, no install bypasses it', () => {
    const rc = stripComments(readFileSync(join(root, '.yarnrc'), 'utf8'));
    const lines = rc.split('\n').filter((line) => /ignore-engines/.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\s*["']?ignore-engines["']?\s+["']?false["']?\s*$/);

    // Всё, что ставит зависимости или задаёт окружение установки: образ, скрипты, Makefile,
    // devcontainer (`postCreateCommand`), compose-файлы и workflow.
    const filesOf = (dir: string, pattern: RegExp) =>
      readdirSync(join(root, dir))
        .filter((f) => pattern.test(f))
        .map((f) => join(dir, f));
    const installers = [
      'Dockerfile',
      'package.json',
      'Makefile',
      ...filesOf('.', /^docker-compose.*\.ya?ml$/),
      ...filesOf('.devcontainer', /./),
      ...filesOf('scripts', /\.sh$/),
      ...filesOf(join('.github', 'workflows'), /\.ya?ml$/),
    ];
    const bypasses = installers.filter((file) =>
      /ignore-engines|IGNORE_ENGINES/i.test(stripComments(readFileSync(join(root, file), 'utf8'))),
    );
    expect(bypasses).toEqual([]);
  });

  it('Dockerfile exists and has multi-stage build', () => {
    const dockerfile = join(root, 'Dockerfile');
    expect(existsSync(dockerfile)).toBe(true);
    // Без комментариев: строка `# FROM node:24-alpine AS runner` не стадия.
    const content = stripComments(readFileSync(dockerfile, 'utf8'));
    expect(content).toContain('FROM node:24-alpine AS builder');
    expect(content).toContain('FROM node:24-alpine AS runner');
    expect(content).toContain('yarn build');
    expect(content).toContain('CMD ["/usr/local/bin/docker-entrypoint.sh"]');
  });

  /**
   * 🔴 `prisma db seed` внутри образа (`LEGACY-294`).
   *
   * Команда сида объявлена в `prisma.config.ts` как `ts-node ./prisma/seed.ts`. Без файла
   * проекта ts-node отдаёт entry-point загрузчику ESM, и тот падает на расширении:
   * `TypeError: Unknown file extension ".ts"`. До 02.09.2026 `tsconfig.json` в runner-стадию
   * не копировался вовсе, то есть сид в образе не запускался ни разу - и обнаружилось это
   * только когда конвейер фронта начал звать его для наполнения базы под e2e.
   *
   * Проверяется наличие всех четырёх частей: сам файл проекта, каталог `prisma` с `seed.ts`,
   * конфигурация с командой сида и бинарь CLI. Пропажа любой из них ломает сид молча -
   * образ собирается и приложение стартует, потому что самому `dist/main.js` ничего
   * из этого не нужно.
   *
   * 🔴 Бинарь CLI (`node_modules/.bin/prisma`) с `LEGACY-100` больше не копируется отдельной
   * строкой - он уже внутри целикового `COPY --from=builder /app/node_modules ./node_modules`
   * (симлинк, который кладёт туда yarn install), точечная копия того же пути поверх была
   * чистым дублем. Проверка, что бинарь останется достижим, живёт ниже - в тесте про цели
   * чистки: он сверяет их с графом `require` бандла CLI.
   */
  it('runner-стадия несёт всё, что нужно для prisma db seed', () => {
    const content = readFileSync(join(root, 'Dockerfile'), 'utf8');
    const runner = content.slice(content.indexOf('AS runner'));
    expect(runner.length).toBeGreaterThan(200);

    expect(runner).toContain('COPY --from=builder /app/tsconfig.json ./tsconfig.json');
    expect(runner).toContain('COPY --from=builder /app/prisma ./prisma');
    expect(runner).toContain('COPY --from=builder /app/prisma.config.ts ./prisma.config.ts');
    expect(runner).toContain('COPY --from=builder /app/node_modules ./node_modules');
  });

  /**
   * 🔴 Одного `tsconfig.json` мало. CLI prisma запускает команду сида через execa
   * **без shell и с `preferLocal: false`**, то есть `ts-node` ищется только в `PATH`,
   * а базовый `PATH` образа `node:24-alpine` каталога `/app/node_modules/.bin`
   * не содержит. Без этой строки сид падает `spawn ts-node ENOENT` уже после того,
   * как файл проекта на месте.
   *
   * ⚠️ Проверка нужна именно здесь, потому что локальные прогоны этот случай
   * не воспроизводят: `yarn` и `npx` дополняют `PATH` сами.
   */
  it('runner-стадия кладёт локальные бинари в PATH', () => {
    const content = readFileSync(join(root, 'Dockerfile'), 'utf8');
    const runner = content.slice(content.indexOf('AS runner'));

    expect(runner).toMatch(/ENV\s+PATH=.*\/app\/node_modules\/\.bin/);
  });

  /**
   * 🔴 `ts-node` и `typescript` попадают в образ **только** потому, что строка
   * `COPY --from=builder /app/node_modules ./node_modules` тащит модули builder'а
   * целиком, вместе с devDependencies. Урезание до production-only проверялось
   * и отвергнуто при разборе `LEGACY-100` (комментарий в Dockerfile перед этой строкой) -
   * оно убьёт сид молча: образ соберётся, `dist/main.js` стартует,
   * а `prisma db seed` в конвейере фронта умрёт, вернув базу к пустому состоянию —
   * то есть вернётся `LEGACY-294` целиком.
   *
   * Поэтому проверяется и то, что модули копируются целиком, и то, что установки
   * с урезанием до production в runner-стадии нет.
   */
  it('runner-стадия не урезает зависимости до production', () => {
    const content = readFileSync(join(root, 'Dockerfile'), 'utf8');
    const runner = content.slice(content.indexOf('AS runner'));
    const code = runner
      .split(/\r?\n/)
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');

    expect(code).toContain('COPY --from=builder /app/node_modules ./node_modules');
    expect(code).not.toMatch(/--production/);
    expect(code).not.toMatch(/--omit=dev/);
  });

  /**
   * `LEGACY-100`. Чистка мёртвого веса обязана стоять в builder-стадии, до
   * `COPY --from=builder /app/node_modules`.
   *
   * 🔴 Слой образа неизменяем. Удаление файлов **после** готового `COPY` не снимает
   * ни байта: исходные файлы остаются лежать в нижнем слое, а `RUN rm` добавляет сверху
   * только whiteout-записи, и размер образа (сумма слоёв) от этого растёт, а не падает.
   * Первая версия правки `LEGACY-100` стояла именно так и не давала выигрыша вовсе -
   * при этом выглядела сделанной.
   */
  it('чистка мёртвого веса стоит в builder-стадии, а не поверх готового слоя (LEGACY-100)', () => {
    const content = readFileSync(join(root, 'Dockerfile'), 'utf8');
    const code = stripComments(content);
    const runnerStart = code.indexOf('AS runner');
    const cleanup = code.search(/RUN\s+find\s+node_modules/);

    expect(cleanup).toBeGreaterThan(-1);
    expect(runnerStart).toBeGreaterThan(-1);
    expect(cleanup).toBeLessThan(runnerStart);
  });

  /**
   * `LEGACY-100`. Цели чистки сверяются с графом `require` бандла CLI prisma,
   * а не с текстом Dockerfile.
   *
   * 🔴 Первая версия правки удаляла `@prisma/studio-core` и `@prisma/dev`, считая их
   * нужными только командам `prisma studio`/`prisma dev`. На деле бандл
   * `node_modules/prisma/build/index.js` требует их на верхнем уровне: без них падает
   * **любой** вызов `prisma`, включая `migrate deploy` из `scripts/docker-entrypoint.sh`.
   * Падение там проглочено (`|| echo`), поэтому контейнер поднялся бы без применённых
   * миграций - молча. Тест на текст Dockerfile такой дефект пропускает, поэтому здесь
   * проверяется сам артефакт.
   */
  it('чистка не трогает пакеты, которые бандл CLI prisma грузит при запуске (LEGACY-100)', () => {
    const content = readFileSync(join(root, 'Dockerfile'), 'utf8');
    const code = stripComments(content);

    const targets = [...code.matchAll(/rm\s+-rf\s+([^\n&|]+)/g)]
      .flatMap((m) => m[1].trim().split(/\s+/))
      .filter((p) => p.startsWith('node_modules/'))
      .map((p) => p.replace(/^node_modules\//, ''));

    expect(targets.length).toBeGreaterThan(0);

    const cliBundle = join(root, 'node_modules', 'prisma', 'build', 'index.js');
    expect(existsSync(cliBundle)).toBe(true);
    const bundle = readFileSync(cliBundle, 'utf8');

    for (const target of targets) {
      const required = new RegExp(`require\\(["']${target.replace(/[/\\]/g, '\\$&')}(["'/])`);
      expect({ target, required: required.test(bundle) }).toEqual({ target, required: false });
    }

    // `ts-node` и `typescript` нужны `prisma db seed` (LEGACY-294) и в цели чистки
    // не входят независимо от того, что скажет про них граф require.
    expect(targets).not.toContain('ts-node');
    expect(targets).not.toContain('typescript');
  });

  /**
   * `LEGACY-100`. Шаблоны `find` удаляют wasm-компиляторы чужих провайдеров и
   * не задевают postgresql - единственный, который объявляет `prisma/schema.prisma`.
   * Сверяется команда, а не комментарий над ней: первая версия теста совпадала
   * с абзацем комментария и оставалась зелёной при вырезанной команде.
   */
  it('чистка снимает wasm чужих провайдеров и оставляет postgresql (LEGACY-100)', () => {
    const content = readFileSync(join(root, 'Dockerfile'), 'utf8');
    const code = stripComments(content);
    const cleanup = code.slice(code.search(/RUN\s+find\s+node_modules/));
    const command = cleanup.slice(0, cleanup.indexOf('\nFROM') + 1 || undefined);

    expect(command).toContain('node_modules/@prisma/client/runtime');
    for (const provider of ['cockroachdb', 'mysql', 'sqlite', 'sqlserver']) {
      expect(command).toContain(`*.${provider}.*`);
    }
    expect(command).not.toContain('postgresql');
  });

  /**
   * `LEGACY-100`. `node_modules` копируется целиком одной строкой ("не урезает
   * зависимости до production" выше) - четыре точечные `COPY` того же
   * `@prisma`/`.prisma`/`prisma`/`.bin/prisma` копировали то, что уже лежало
   * внутри, вторым слоем поверх тех же файлов с новым mtime.
   */
  it('runner-стадия не дублирует то, что уже внутри целикового node_modules', () => {
    const content = readFileSync(join(root, 'Dockerfile'), 'utf8');
    const runner = content.slice(content.indexOf('AS runner'));

    expect(runner).not.toContain(
      'COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma',
    );
    expect(runner).not.toContain(
      'COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma',
    );
    expect(runner).not.toContain(
      'COPY --from=builder /app/node_modules/prisma ./node_modules/prisma',
    );
    expect(runner).not.toContain(
      'COPY --from=builder /app/node_modules/.bin/prisma ./node_modules/.bin/prisma',
    );
  });

  it('docker-compose.prod.yml exists and wires app->postgres', () => {
    const compose = join(root, 'docker-compose.prod.yml');
    expect(existsSync(compose)).toBe(true);
    const content = readFileSync(compose, 'utf8');
    expect(content).toMatch(/services:\s*[\s\S]*app:/);
    expect(content).toMatch(/depends_on:\s*[\s\S]*postgres/);
    expect(content).toMatch(/image: postgres:14/);
  });

  it('.dockerignore exists and ignores common dev files', () => {
    const ignore = join(root, '.dockerignore');
    expect(existsSync(ignore)).toBe(true);
    const content = readFileSync(ignore, 'utf8');
    expect(content).toContain('node_modules');
    expect(content).toContain('dist');
    expect(content).toContain('**/*.spec.ts');
  });

  it('.dockerignore исключает .env и .env.* (LEGACY-457)', () => {
    const lines = readFileSync(join(root, '.dockerignore'), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim());
    expect(lines).toContain('.env');
    expect(lines).toContain('.env.*');
    expect(lines).toContain('**/.env');
    expect(lines).toContain('**/.env.*');
    // Исключение вида `!.env.prod` вернуло бы файл в контекст сборки.
    expect(lines.filter((l) => /^!.*\.env/.test(l))).toEqual([]);
  });

  it('builder ставит зависимости с --frozen-lockfile (LEGACY-457)', () => {
    const dockerfile = stripComments(readFileSync(join(root, 'Dockerfile'), 'utf8'));
    expect(dockerfile).toMatch(/^RUN yarn install --frozen-lockfile\s*$/m);
  });

  it('провал prisma:generate не глушится (LEGACY-457)', () => {
    const dockerfile = stripComments(readFileSync(join(root, 'Dockerfile'), 'utf8'));
    expect(dockerfile).toMatch(/^RUN yarn prisma:generate\s*$/m);
    expect(dockerfile).not.toMatch(/prisma:generate[^\n]*\|\|/);
  });

  it('runner работает от node, каталоги хранилища созданы и отданы ему (LEGACY-457)', () => {
    const dockerfile = stripComments(readFileSync(join(root, 'Dockerfile'), 'utf8'));
    const runnerStart = dockerfile.lastIndexOf('FROM node:24-alpine AS runner');
    expect(runnerStart).toBeGreaterThanOrEqual(0);
    const runner = dockerfile.slice(runnerStart);
    expect(runner).toMatch(
      /^RUN mkdir -p var\/uploads var\/rights-files && chown -R node:node var\s*$/m,
    );
    const userAt = runner.search(/^USER node\s*$/m);
    expect(userAt).toBeGreaterThanOrEqual(0);
    // USER после chown и после всех RUN: иначе apk add / chmod упадут не от root.
    expect(runner.lastIndexOf('RUN ')).toBeLessThan(userAt);
    expect(runner).not.toMatch(/^USER (root|0)\b/m);
    // После USER - только EXPOSE и CMD: любой RUN/COPY/ENV после него шёл бы не от root.
    const tail = runner
      .slice(userAt)
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean);
    expect(tail.every((line) => /^(EXPOSE|CMD) /.test(line))).toBe(true);
  });

  describe('entrypoint: проверка записи в каталоги локального хранилища (LEGACY-457)', () => {
    const entry = join(root, 'scripts', 'docker-entrypoint.sh');
    const STORAGE_VARS = [
      'STORAGE_DRIVER',
      'LOCAL_UPLOADS_DIR',
      'RIGHTS_FILES_LOCAL_DIR',
      'DATABASE_URL',
    ];
    const created: string[] = [];
    afterAll(() => created.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

    // Рабочий каталог без dist/main.js: прошедшая проверка доходит до сообщения о нём.
    // `failMktemp` кладёт в начало PATH `mktemp`, который всегда отказывает: так исполняется
    // ветка «каталог есть, а записи в него нет» (том под root) независимо от того, под кем идёт тест.
    function run(env: Record<string, string>, opts: { failMktemp?: boolean } = {}) {
      const cwd = mkdtempSync(join(tmpdir(), 'entrypoint-'));
      created.push(cwd);
      const blocker = join(cwd, 'blocker');
      writeFileSync(blocker, 'file');
      const base = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !STORAGE_VARS.includes(name)),
      );
      let path = process.env.PATH ?? '';
      if (opts.failMktemp) {
        const shim = join(cwd, 'shim');
        mkdirSync(shim);
        writeFileSync(join(shim, 'mktemp'), '#!/bin/sh\nexit 1\n');
        chmodSync(join(shim, 'mktemp'), 0o755);
        path = `${shim}${process.platform === 'win32' ? ';' : ':'}${path}`;
      }
      const resolved = Object.fromEntries(
        Object.entries(env).map(([name, value]) => [
          name,
          value.replace('{blocker}', blocker).replace('{cwd}', cwd),
        ]),
      );
      const r = spawnSync('bash', [entry], {
        cwd,
        env: { ...base, PATH: path, ...resolved },
        encoding: 'utf8',
      });
      return { ...r, cwd };
    }

    it('local и пустой драйвер: каталог не создаётся - отказ с понятной ошибкой', () => {
      for (const driver of ['local', '', 'LOCAL']) {
        const r = run({ STORAGE_DRIVER: driver, LOCAL_UPLOADS_DIR: '{blocker}/uploads' });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('is not writable');
        expect(r.stderr).toContain('blocker/uploads');
      }
    });

    it('каталог есть, а записи в него нет (том под root) - отказ', () => {
      const r = run({ STORAGE_DRIVER: 'local' }, { failMktemp: true });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("directory './var/uploads' is not writable");
    });

    it('каталог файлов прав тоже проверяется', () => {
      const r = run({ LOCAL_UPLOADS_DIR: '{cwd}/up', RIGHTS_FILES_LOCAL_DIR: '{blocker}/rights' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('blocker/rights');
    });

    it('пишущиеся каталоги (в том числе умолчания) проверку проходят и пробных файлов не оставляют', () => {
      const r = run({ STORAGE_DRIVER: 'local' });
      expect(r.stderr).not.toContain('is not writable');
      expect(r.stderr).toContain('dist/main.js not found');
      expect(readdirSync(join(r.cwd, 'var', 'uploads'))).toEqual([]);
      expect(readdirSync(join(r.cwd, 'var', 'rights-files'))).toEqual([]);
    });

    it('r2 (в любом регистре): каталоги не проверяются', () => {
      for (const driver of ['r2', 'R2']) {
        const r = run(
          { STORAGE_DRIVER: driver, LOCAL_UPLOADS_DIR: '{blocker}/uploads' },
          { failMktemp: true },
        );
        expect(r.stderr).not.toContain('is not writable');
        expect(r.stderr).toContain('dist/main.js not found');
      }
    });

    it('выбор драйвера и умолчания совпадают с фабриками приложения', () => {
      const script = readFileSync(entry, 'utf8');
      const src = (relPath: string) => readFileSync(join(root, 'src', 'shared', relPath), 'utf8');
      const factory = "(process.env.STORAGE_DRIVER || 'local').toLowerCase()";
      expect(src('storage/storage.module.ts')).toContain(factory);
      expect(src('rights-file-storage/rights-file-storage.module.ts')).toContain(factory);
      expect(src('storage/storage.module.ts')).toContain("driver === 'r2'");
      expect(src('rights-file-storage/rights-file-storage.module.ts')).toContain("driver === 'r2'");
      expect(script).toContain('${STORAGE_DRIVER:-local}');
      expect(script).toContain('[ "$storage_driver" != "r2" ]');
      expect(src('storage/local.storage.ts')).toContain(
        "process.env.LOCAL_UPLOADS_DIR || './var/uploads'",
      );
      expect(script).toContain('${LOCAL_UPLOADS_DIR:-./var/uploads}');
      expect(src('rights-file-storage/rights-file-storage.module.ts')).toContain(
        "process.env.RIGHTS_FILES_LOCAL_DIR || './var/rights-files'",
      );
      expect(script).toContain('${RIGHTS_FILES_LOCAL_DIR:-./var/rights-files}');
    });
  });

  it('entrypoint script exists and starts app', () => {
    const entry = join(root, 'scripts', 'docker-entrypoint.sh');
    expect(existsSync(entry)).toBe(true);
    const content = readFileSync(entry, 'utf8');
    expect(content).toContain('prisma migrate deploy');
    expect(content).toContain('exec node dist/main.js');
  });
});
