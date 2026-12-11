import { SEO_LEXICON_RU } from './lexicon/ru';
import { seedSeoCandidates } from './seo-seed';

describe('seedSeoCandidates (F09-1)', () => {
  it('expands title, author and every entity name, without duplicates by normalized form', () => {
    const out = seedSeoCandidates(SEO_LEXICON_RU, 'Обломов', 'Иван Гончаров', [
      { name: 'Андрей Штольц' },
      { name: 'Ольга Ильинская' },
    ]);
    const phrases = out.map((c) => c.phrase);
    expect(phrases).toContain('Обломов');
    expect(phrases).toContain('Обломов Иван Гончаров');
    expect(phrases).toContain('Андрей Штольц характеристика');
    expect(phrases).toContain('образ Ольга Ильинская');
    expect(new Set(out.map((c) => c.normalized)).size).toBe(out.length);
  });

  it('runs every non-hero template for each alternative title', () => {
    const out = seedSeoCandidates(
      SEO_LEXICON_RU,
      'Обломов',
      'Иван Гончаров',
      [],
      ['Сон Обломова'],
    ).map((c) => c.normalized);
    expect(out).toEqual(expect.arrayContaining(['обломов отзывы', 'сон обломова отзывы']));
  });

  // F09-9, калибровка по выгрузке: «Дориана Грэя» дал 17 двойников тех же запросов.
  it('keeps an alternative title spelled with э for е as one phrase, without its own templates', () => {
    const out = seedSeoCandidates(
      SEO_LEXICON_RU,
      'Портрет Дориана Грея',
      'Оскар Уайльд',
      [{ name: 'Лорд Генри' }],
      ['Портрет Дориана Грэя', 'Дориан Грей'],
    ).map((c) => c.normalized);
    expect(out.filter((p) => p.includes('грэя'))).toEqual(['портрет дориана грэя']);
    expect(out).toEqual(
      expect.arrayContaining(['портрет дориана грея отзывы', 'дориан грей отзывы']),
    );
    // Шаблоны — по первому написанию, основному: и э, и ё.
    const back = seedSeoCandidates(SEO_LEXICON_RU, 'Чёрный Грэй', 'А', [], ['Черный Грей']).map(
      (c) => c.normalized,
    );
    expect(back).toContain('черный грэй отзывы');
    expect(back).toContain('черный грей');
    expect(back).not.toContain('черный грей отзывы');
  });

  it('keeps {n} templates for a hero named by title words («образ Онегина» — запрос про героя)', () => {
    const out = seedSeoCandidates(SEO_LEXICON_RU, 'Обломов', 'Иван Гончаров', [
      { name: 'Обломов' },
    ]);
    expect(out.map((c) => c.normalized)).toEqual(
      expect.arrayContaining(['обломов характеристика', 'образ обломов']),
    );
  });

  it('collapses whitespace and keeps the first spelling of a repeated phrase', () => {
    const out = seedSeoCandidates(SEO_LEXICON_RU, '  Тихая   гавань ', 'Автор', [
      { name: 'Фома' },
      { name: 'ФОМА' },
    ]);
    expect(out.find((c) => c.normalized === 'фома характеристика')?.phrase).toBe(
      'Фома характеристика',
    );
    expect(out.find((c) => c.normalized === 'тихая гавань')?.phrase).toBe('Тихая гавань');
  });

  it('substitutes book data literally: `$` sequences and `{a}` inside a title stay as written', () => {
    const out = seedSeoCandidates(SEO_LEXICON_RU, "Money $$ $& $' {a}", 'Автор', []);
    expect(out.map((c) => c.phrase)).toContain("Money $$ $& $' {a} отзывы");
    expect(out.some((c) => c.phrase.includes('Автор отзывы'))).toBe(false);
  });
});
