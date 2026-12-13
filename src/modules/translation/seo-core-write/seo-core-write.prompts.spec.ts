import {
  SEO_CLASSIFY_MESSAGES,
  GOLDEN_CLASSIFY_INPUT,
} from './seo-core-write.prompts.spec-fixtures';
import { SeoTarget } from '@prisma/client';
import type { LlmStageDefinition, LlmStageRegistry } from '../../llm/llm-stages.registry';
import { SEO_EXCLUDE_FOREIGN_WORK, SEO_EXCLUDE_OFFTOPIC } from '../../seo-core/seo-distribute';
import { WORLD_SELECT_DEFINITION } from '../world-write/world-write.constants';
import {
  registerSeoCoreWriteStages,
  SEO_CORE_CLASSIFY_STAGE,
  SEO_CORE_EXPAND_STAGE,
  SEO_CORE_WRITE_STAGE_DEFINITIONS,
  SEO_CORE_WRITE_TASK_KIND,
  SEO_EXPAND_MAX,
} from './seo-core-write.constants';
import {
  JUNK_QUERY_RULE,
  KEYLESS_THING_RULE,
  MINOR_CHARACTER_RULE,
  SEO_MODEL_TARGETS,
  seoClassifyRequest,
  seoExpandRequest,
} from './seo-core-write.prompts';

/**
 * Этапы и промпты хода «Build SEO core» (хвост `F09-3`, решение `F09 | F09-4 круг 1` R2): предел
 * ответа этапов, ключевые строки промптов и список разделов модели без `main_meta` (R3).
 */
describe('seo-core-write stages and prompts (F09-3)', () => {
  it('both stages take the model of the hero choice with their own answer limits', () => {
    const byStage = new Map(SEO_CORE_WRITE_STAGE_DEFINITIONS.map((d) => [d.stage, d] as const));
    expect([...byStage.keys()]).toEqual([SEO_CORE_EXPAND_STAGE, SEO_CORE_CLASSIFY_STAGE]);
    for (const definition of byStage.values()) {
      expect(definition).toEqual({
        ...WORLD_SELECT_DEFINITION,
        stage: definition.stage,
        // ревью F09-3 круг 2: 8 000 с запасом 3 000 обрывали ответ на 300 фразах и пакете из 100
        maxTokens: 16_000,
        reasoningAnswerReserve: 9_000,
      });
    }
  });

  it('registers both stages and binds them to the run task kind', () => {
    const registered: LlmStageDefinition[] = [];
    const bound: Array<[string, readonly string[]]> = [];
    const stages = {
      register: (d: LlmStageDefinition) => registered.push(d),
      registerTaskStages: (kind: string, names: readonly string[]) => bound.push([kind, names]),
    };
    registerSeoCoreWriteStages(stages as unknown as LlmStageRegistry);
    expect(registered.map((d) => d.stage)).toEqual([
      SEO_CORE_EXPAND_STAGE,
      SEO_CORE_CLASSIFY_STAGE,
    ]);
    expect(bound).toEqual([
      [SEO_CORE_WRITE_TASK_KIND, [SEO_CORE_EXPAND_STAGE, SEO_CORE_CLASSIFY_STAGE]],
    ]);
  });

  it('the model names every section but excluded and main_meta', () => {
    expect([...SEO_MODEL_TARGETS].sort()).toEqual(
      Object.values(SeoTarget)
        .filter((t) => t !== 'excluded' && t !== 'main_meta')
        .sort(),
    );
  });

  it('expansion prompt: the limit, the language, no piracy, the book data fenced', () => {
    const { messages, jsonSchema } = seoExpandRequest({
      language: 'ru',
      title: 'Обломов',
      altTitles: ['Сон Обломова'],
      author: 'Иван Гончаров',
      year: 1859,
      characters: [{ name: 'Штольц', forms: ['штольц', 'андрей штольц'] }],
      themes: ['обломовщина'],
      seeds: ['обломов отзывы'],
    });
    expect(jsonSchema.name).toBe(SEO_CORE_EXPAND_STAGE);
    const [system, user] = messages.map((m) => m.content);
    expect(system).toContain(`Propose up to ${SEO_EXPAND_MAX} queries`);
    expect(system).toContain('Russian (language code "ru")');
    expect(system).toContain('No piracy: no "download"');
    expect(system).toContain('Do not repeat the queries of the SEEDS block.');
    // F09-9, калибровка: обрубки («относится ли к») не предлагаются.
    expect(system).toContain('never a phrase cut off in the middle');
    expect(user).toContain('title: Обломов\nother titles: Сон Обломова\nauthor: Иван Гончаров');
    expect(user).toContain('first published: 1859');
    expect(user).toContain('Штольц: штольц, андрей штольц');
    expect(user).toContain('<<<SEEDS\nобломов отзывы\nSEEDS>>>');
  });

  it('classification prompt: sections without main_meta, exclusions, intents, every number once', () => {
    const { messages, jsonSchema } = seoClassifyRequest({
      language: 'en',
      title: 'Oblomov',
      altTitles: [],
      author: 'Ivan Goncharov',
      entities: [{ key: 'stolz', type: 'character', name: 'Andrei Stolz' }],
      queries: [
        { n: 1, phrase: 'oblomov sofa', check: false },
        { n: 2, phrase: 'anna and the king', check: true },
      ],
    });
    expect(jsonSchema.name).toBe(SEO_CORE_CLASSIFY_STAGE);
    const [system, user] = messages.map((m) => m.content);
    for (const target of SEO_MODEL_TARGETS) expect(system).toContain(`"${target}"`);
    expect(system).not.toContain('main_meta');
    expect(system).toContain(`exclude: "${SEO_EXCLUDE_FOREIGN_WORK}"`);
    expect(system).toContain(`"${SEO_EXCLUDE_OFFTOPIC}" when it is meaningless, cut off`);
    expect(system).toContain(
      'intent: "read", "plot", "meaning", "character", "quote", "question" or "find"',
    );
    expect(system).toContain('Answer every number of the list exactly once.');
    expect(user).toContain('stolz (character): Andrei Stolz');
    expect(user).toContain('1: oblomov sofa\n2 [check]: anna and the king');
    expect(user).toContain('other titles: NONE');
  });

  // F09-9, выгрузка владельца 13.12.2026: название на двух языках, искажённое название и чужое слово —
  // нецелевые; падежная форма названия, иноязычное название, автор и «online» — нет (ревью круг 1).
  it('classification prompt: junk queries are offtopic, title forms and borrowed words are not', () => {
    const [system] = seoClassifyRequest(GOLDEN_CLASSIFY_INPUT).messages.map((m) => m.content);
    expect(system).toContain(`or not about this book, ${JUNK_QUERY_RULE}otherwise "". `);
    expect(JUNK_QUERY_RULE).toContain('repeats the title in two languages');
    expect(JUNK_QUERY_RULE).toContain('a word added inside the title');
    expect(JUNK_QUERY_RULE).toContain('another grammatical form of a title word');
    expect(JUNK_QUERY_RULE).toContain(
      'neither a title of the book in any language, nor the name of its author',
    );
    expect(JUNK_QUERY_RULE).toContain('(such as "online")');
    expect(JUNK_QUERY_RULE).toContain('a name of a character written in another alphabet');
  });

  // F09-5, хвост живой проверки F09-3: второстепенный герой без своего ключа не привязывается
  // к главному (тётя Марлоу, невеста Курца, племянник управляющего, «генеральный директор»).
  it('classification prompt: a minor character without a key gets no key of a main character', () => {
    const [system] = seoClassifyRequest(GOLDEN_CLASSIFY_INPUT).messages.map((m) => m.content);
    expect(system).toContain(MINOR_CHARACTER_RULE);
    expect(MINOR_CHARACTER_RULE).toContain('gets entity "", never the key of the main character');
    expect(MINOR_CHARACTER_RULE).toContain('a relative, bride, servant or subordinate');
    expect(MINOR_CHARACTER_RULE).toContain('named only by a post or title');
    // Правило стоит в описании поля entity, сразу после него — модель читает их вместе.
    expect(system).toContain(
      `"" for every other target. ${MINOR_CHARACTER_RULE}${KEYLESS_THING_RULE}intent:`,
    );
  });

  // Решение `F09 | F09-4 круг 5 X1 уточнение`: без подсказок GSC запрос разметки — байт-в-байт эталон (F09-3 + правило второстепенного героя F09-5).
  it('without GSC hints the classification request is exactly the golden one (F09-3 + minor character rule)', () => {
    expect(seoClassifyRequest(GOLDEN_CLASSIFY_INPUT).messages).toEqual(SEO_CLASSIFY_MESSAGES);
  });

  it('a GSC hint marks only its query and adds the hint rule once', () => {
    const request = seoClassifyRequest({
      ...GOLDEN_CLASSIFY_INPUT,
      queries: [
        { n: 1, phrase: 'heart of darkness summary', check: false, page: 'summary' },
        { n: 2, phrase: 'apocalypse now', check: true, page: null },
      ],
    });
    const [system, user] = request.messages;
    expect(system.content).toContain('Queries marked [gsc: <target>]');
    expect(system.content).toContain('take it as a hint, not an order');
    expect(user.content).toContain('1 [gsc: summary]: heart of darkness summary');
    expect(user.content).toContain('2 [check]: apocalypse now');
    expect(user.content).not.toContain('2 [check] [gsc');
  });
});
