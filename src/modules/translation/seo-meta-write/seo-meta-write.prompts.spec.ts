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
    analysis: '',
    facts: {
      hasReader: true,
      hasAudio: false,
      hasSummary: true,
      hasAnalysis: false,
      firstPublishedYear: 1859,
      originalTitle: null,
      originalLanguage: null,
      genre: 'Роман',
      alternativeTitles: [],
    },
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

  // README `F09` D9, решение `F09 | F09-9 п.7b` 4а, 5а (заменяет запрет Q10 в этой части): мета
  // обещает только то, что у версии есть; пересказ, анализ и разделы — только ключами.
  it('the meta call promises only what the version offers: read online and free with a reader, no audio without it (D9)', () => {
    const system = seoMetaRequest(input).messages[0].content;
    expect(system).toContain(
      'You may add one short promise from the BOOK block: that it can be read online.',
    );
    // D9, решение `F09 | F09-9 п.7b` круг 2 В3: при читалке «бесплатно» в мете обязательно, без «download».
    expect(system).toContain(
      'The meta description must say in one or two words that the book is free on this website (never "download")',
    );
    expect(system).toContain('Never mention audio or an audiobook.');
    expect(system).not.toContain('that it has an audiobook');
    expect(system).toContain(
      'No words about a summary, an analysis, characters or other sections of the page, unless such words are among the keywords',
    );
    // Название обязательно, автор — только если влезает (Q12).
    expect(system).toContain('add its author only if the title still fits');
  });

  it('the meta call may name the audiobook only with audio, and promises nothing for a version without reader and audio (4а)', () => {
    const audio = seoMetaRequest({
      ...input,
      facts: { ...input.facts, hasReader: false, hasAudio: true },
    }).messages[0].content;
    expect(audio).toContain('that it has an audiobook.');
    expect(audio).toContain(
      'The meta description must say in one or two words that the book is free on this website',
    );
    expect(audio).toContain('Never promise reading it online.');
    expect(audio).not.toContain('Never mention audio');
    const referral = seoMetaRequest({
      ...input,
      facts: { ...input.facts, hasReader: false, hasAudio: false },
    }).messages[0].content;
    expect(referral).toContain('Never promise anything about the website');
    expect(referral).not.toContain('free on this website');
  });

  // Круг 2, В2: запрет на сюжет в мете — только когда пусты и описание, и пересказ, и анализ.
  it('the meta is told the blocks are empty only without description, summary and analysis', () => {
    const empty = { ...input, description: '', summary: '', analysis: '' };
    const rule = 'The DESCRIPTION, SUMMARY and ANALYSIS blocks are empty';
    expect(seoMetaRequest(empty).messages[0].content).toContain(rule);
    expect(
      seoMetaRequest({ ...empty, analysis: 'Обломовщина.' }).messages[0].content,
    ).not.toContain(rule);
  });

  it('the BOOK block carries the version facts from the database and what the site offers (7b)', () => {
    const all = text(
      seoDescriptionRequest({
        ...input,
        facts: {
          ...input.facts,
          originalTitle: 'Oblomov',
          originalLanguage: 'ru',
          alternativeTitles: ['Обломовщина'],
        },
      }),
    );
    expect(all).toContain('first published: 1859');
    expect(all).toContain('genre: Роман');
    expect(all).toContain('original title: Oblomov');
    expect(all).toContain('other titles: Обломовщина');
    expect(all).toContain('original language: ru');
    expect(all).toContain(
      'on this website: the full text to read online, a summary; reading on the website is free',
    );
    // Бесплатно ровно то, что есть: слушание — только при аудио (D9).
    expect(all).not.toContain('listening on the website');
    // Нет признака — нет строки: модель не получает пустых полей.
    expect(text(seoMetaRequest(input))).not.toContain('original title:');
  });

  it('the description follows D8: four or five paragraphs, the site paragraph last, never audio (D8, D9)', () => {
    const system = seoDescriptionRequest({
      ...input,
      facts: { ...input.facts, hasAudio: true },
    }).messages[0].content;
    expect(system).toContain('Four or five paragraphs');
    expect(system).toContain('the plot without the ending');
    expect(system).toContain(
      'The last paragraph says what this website offers for the book, only from the BOOK block: the full text to read online, a summary, and that reading here is free.',
    );
    expect(system).toContain('Never mention audio or an audiobook.');
    const referral = seoDescriptionRequest({
      ...input,
      facts: { ...input.facts, hasReader: false, hasSummary: false },
    }).messages[0].content;
    expect(referral).toContain('Do not write about the website');
    // План без абзаца о сайте: иначе порядок требует его, а следующая фраза запрещает.
    expect(referral).not.toContain('what this website offers');
    expect(referral).toContain('Four paragraphs');
    expect(referral).not.toContain('reading here is free');
    // Аудиоверсия с пересказом: бесплатна, но читалки нет — «читать бесплатно» описание не обещает (D9).
    const audioOnly = seoDescriptionRequest({
      ...input,
      facts: { ...input.facts, hasReader: false, hasAudio: true },
    });
    expect(audioOnly.messages[0].content).toContain('only from the BOOK block: a summary. ');
    expect(audioOnly.messages[0].content).not.toContain('reading here is free');
    expect(text(audioOnly)).toContain(
      'on this website: the audiobook, a summary; listening on the website is free',
    );
  });

  it('the analysis main idea goes into the support block (2а)', () => {
    const all = text(seoDescriptionRequest({ ...input, analysis: 'Обломовщина как болезнь.' }));
    expect(all).toContain('Обломовщина как болезнь.');
    expect(all).toContain('the main idea of its analysis in the ANALYSIS block');
  });

  it('without a description, a summary and an analysis the meta call is told to write from the title and author only (Q13)', () => {
    const rule = 'write the meta description from the title and the author only';
    expect(
      seoMetaRequest({ ...input, description: ' ', summary: '' }).messages[0].content,
    ).toContain(rule);
    expect(seoMetaRequest(input).messages[0].content).not.toContain(rule);
    expect(seoMetaRequest({ ...input, summary: '' }).messages[0].content).not.toContain(rule);
    expect(seoMetaRequest({ ...input, description: '' }).messages[0].content).not.toContain(rule);
    expect(
      seoMetaRequest({ ...input, description: '', summary: '', analysis: 'Мысль.' }).messages[0]
        .content,
    ).not.toContain(rule);
  });

  it('both calls aim below the hard limits and forbid keyword facts absent from the blocks (live check F09-6)', () => {
    const meta = seoMetaRequest(input).messages[0].content;
    const description = seoDescriptionRequest(input).messages[0].content;
    expect(meta).toContain('aim for 120 to 145');
    expect(description).toContain('aim for 2200 to 2800');
    expect(description).toContain('No praise or assessment the blocks do not make');
    for (const system of [meta, description]) {
      expect(system).toContain('a keyword never brings a fact into the text');
    }
  });

  it('an empty description, summary or analysis goes as NONE, not an empty block', () => {
    const all = text(seoMetaRequest({ ...input, description: ' ', summary: '' }));
    expect(all.match(/\nNONE\n/g)?.length).toBe(3);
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
