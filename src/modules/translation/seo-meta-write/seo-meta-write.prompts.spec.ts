import { SEO_KEYWORDS_LABEL } from '../../seo-core/prompt-keywords';
import type { LlmStageDefinition, LlmStageRegistry } from '../../llm/llm-stages.registry';
import {
  registerSeoMetaWriteStages,
  SEO_DESCRIPTION_MAX,
  SEO_META_DESCRIPTION_MAX,
  SEO_META_TITLE_MAX,
  SEO_META_WRITE_STAGE,
  SEO_META_WRITE_TASK_KIND,
} from './seo-meta-write.constants';
import {
  seoDescriptionLengthErrors,
  seoDescriptionRequest,
  seoMetaLengthErrors,
  seoMetaRequest,
  type SeoMetaInput,
} from './seo-meta-write.prompts';

/**
 * Промпты хода «Generate meta from core» (`F09-6`, `tech.md` §7): ключи своего раздела в огороженном
 * блоке и правило ключей в системном сообщении; длины меты 60/155 проверяет код.
 */
describe('seo-meta-write prompts (F09-6)', () => {
  const input: SeoMetaInput = {
    language: 'ru',
    title: 'Обломов',
    author: 'Иван Гончаров',
    description: 'Роман о помещике.',
    summary: 'Илья Ильич лежит на диване.',
    keys: { primary: ['обломов читать', 'обломов гончаров'], secondary: [] },
  };
  const text = (req: { messages: Array<{ content: string }> }) =>
    req.messages.map((m) => m.content).join('\n');

  it.each([
    ['meta', seoMetaRequest],
    ['description', seoDescriptionRequest],
  ])('the %s call carries the keywords of its section and the keyword rule', (_, request) => {
    const req = request(input);
    const all = text(req);
    expect(all).toContain('- обломов читать');
    expect(all).toContain('- обломов гончаров');
    expect(all).toContain(SEO_KEYWORDS_LABEL);
    expect(req.messages[0].content).toContain('Search keywords:');
    // F09-9 п.8: числа — только из опоры.
    expect(req.messages[0].content).toContain('Every number and year in the text');
    // Опора — описание и пересказ версии (Q4), текста глав в промпте нет.
    expect(all).toContain('Роман о помещике.');
    expect(all).toContain('Илья Ильич лежит на диване.');
  });

  it('registers the stage and binds it to the run task kind', () => {
    const registered: LlmStageDefinition[] = [];
    const bound: Array<[string, readonly string[]]> = [];
    const stages = {
      register: (d: LlmStageDefinition) => registered.push(d),
      registerTaskStages: (kind: string, names: readonly string[]) => bound.push([kind, names]),
    };
    registerSeoMetaWriteStages(stages as unknown as LlmStageRegistry);
    expect(registered.map((d) => d.stage)).toEqual([SEO_META_WRITE_STAGE]);
    expect(bound).toEqual([[SEO_META_WRITE_TASK_KIND, [SEO_META_WRITE_STAGE]]]);
  });

  it('the meta call names the length limits of the title and the description', () => {
    const system = seoMetaRequest(input).messages[0].content;
    expect(system).toContain(`at most ${SEO_META_TITLE_MAX} characters`);
    expect(system).toContain(`at most ${SEO_META_DESCRIPTION_MAX}`);
  });

  it('the meta call describes the book only: no promise of the page or site sections (Q10)', () => {
    const system = seoMetaRequest(input).messages[0].content;
    const rules = system.split('Never promise')[0];
    for (const word of ['summary', 'analysis', 'its characters', 'read online', 'reader finds']) {
      expect(rules.toLowerCase()).not.toContain(word);
    }
    expect(system).toContain('Never promise what the page or the website contains');
    // Название обязательно, автор — только если влезает (Q12).
    expect(system).toContain('add its author only if the title still fits');
  });

  it('without a description and a summary the meta call is told to write from the title and author only (Q13)', () => {
    const rule = 'write the meta description from the title and the author only';
    expect(
      seoMetaRequest({ ...input, description: ' ', summary: '' }).messages[0].content,
    ).toContain(rule);
    expect(seoMetaRequest(input).messages[0].content).not.toContain(rule);
    expect(seoMetaRequest({ ...input, summary: '' }).messages[0].content).not.toContain(rule);
    expect(seoMetaRequest({ ...input, description: '' }).messages[0].content).not.toContain(rule);
  });

  it('both calls aim below the hard limits and forbid keyword facts absent from the blocks (live check F09-6)', () => {
    const meta = seoMetaRequest(input).messages[0].content;
    const description = seoDescriptionRequest(input).messages[0].content;
    expect(meta).toContain('aim for 120 to 145');
    expect(description).toContain('aim for 700 to 1000');
    expect(description).toContain('No praise or assessment the blocks do not make');
    for (const system of [meta, description]) {
      expect(system).toContain('a keyword never brings a fact into the text');
    }
  });

  it('an empty description or summary goes as NONE, not an empty block', () => {
    const all = text(seoMetaRequest({ ...input, description: ' ', summary: '' }));
    expect(all.match(/\nNONE\n/g)?.length).toBe(2);
  });

  describe('seoMetaLengthErrors', () => {
    const t = (n: number) => 'a'.repeat(n);

    it('a remark names how many characters to remove (live check F09-6)', () => {
      expect(seoMetaLengthErrors({ title: 'x', description: t(196) })).toEqual([
        'description is 196 characters, at most 155: remove at least 41 characters, rewrite it ' +
          'shorter rather than trimming words',
      ]);
    });

    it('takes the limits exactly', () => {
      expect(
        seoMetaLengthErrors({
          title: t(SEO_META_TITLE_MAX),
          description: t(SEO_META_DESCRIPTION_MAX),
        }),
      ).toEqual([]);
    });

    it.each([
      ['a title over 60', { title: t(SEO_META_TITLE_MAX + 1), description: 'x' }, 'title is 61'],
      [
        'a description over 155',
        { title: 'x', description: t(SEO_META_DESCRIPTION_MAX + 1) },
        'description is 156',
      ],
      ['an empty title', { title: '  ', description: 'x' }, 'title is empty'],
      ['an empty description', { title: 'x', description: '' }, 'description is empty'],
    ])('refuses %s', (_, value, error) => {
      expect(seoMetaLengthErrors(value).join('; ')).toContain(error);
    });
  });

  describe('seoDescriptionLengthErrors', () => {
    it('takes the limit and refuses over it or empty', () => {
      expect(seoDescriptionLengthErrors({ description: 'a'.repeat(SEO_DESCRIPTION_MAX) })).toEqual(
        [],
      );
      expect(
        seoDescriptionLengthErrors({ description: 'a'.repeat(SEO_DESCRIPTION_MAX + 1) }),
      ).toHaveLength(1);
      expect(seoDescriptionLengthErrors({ description: ' ' })).toEqual(['description is empty']);
    });
  });
});
