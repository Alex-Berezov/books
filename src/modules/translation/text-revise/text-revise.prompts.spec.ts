import {
  REVISE_RULE,
  reviseAuthorRequest,
  reviseReviewRemarkKept,
  reviseReviewRequest,
} from './text-revise.prompts';
import { ReviseTarget } from './text-revise.data';
import { promptText } from './text-revise.sources';
import { DraftRemark } from '../draft-quality/text-checks';

/**
 * Промпт автора правки (`F10-1`): D9 («бесплатно», аудио) - правило вида пересказа и анализа, а не
 * общее `REVISE_RULE`, которое унаследуют будущие виды (`F10-3`).
 */
const systemOf = (target: ReviseTarget): string =>
  reviseAuthorRequest(
    { target, language: 'en', current: 'text', remark: null, keys: null },
    null,
  ).messages.find((m) => m.role === 'system')?.content ?? '';

/** Запрос проверяющей: системный текст и коды её формы ответа. */
const reviewOf = (target: ReviseTarget, remark: string | null, longText = true) => {
  const request = reviseReviewRequest({
    target,
    language: 'en',
    before: 'before',
    after: 'after',
    remark,
    longText,
    support: 'none',
  });
  return {
    system: request.messages.find((m) => m.role === 'system')?.content ?? '',
    schema: JSON.stringify(request.jsonSchema.schema),
  };
};

const FULL = { kind: 'summary', part: 'full' } as const;
const BRIEF = { kind: 'summary', part: 'brief' } as const;
const SECTION = { kind: 'summary', part: 'section', number: 1 } as const;
const MAIN_IDEA = { kind: 'analysis', block: 'mainIdea' } as const;

const lengthRemark: DraftRemark = { code: 'REVISE_LENGTH', where: 'x', note: 'y', by: 'model' };
const factRemark: DraftRemark = { code: 'FACT_UNSUPPORTED', where: 'x', note: 'y', by: 'model' };

describe('text-revise prompts (F10-1)', () => {
  it('F10-1a п.3: факт facts.* - в промпт простым текстом, ответ - простым текстом, не JSON', () => {
    const fact: ReviseTarget = { kind: 'analysis', block: 'facts.settingPlace' };
    expect(promptText(fact, 'Paris')).toBe('Paris');
    expect(promptText(MAIN_IDEA, { text: 'Idea.' })).toContain('"text": "Idea."');
    expect(systemOf(fact)).toContain('plain text, not JSON');
    expect(systemOf(fact)).not.toContain('whole JSON of the block');
    expect(systemOf(MAIN_IDEA)).toContain('whole JSON of the block');
  });

  it('the common rule carries no D9; the summary and the analysis rules ban the site, free reading and audio outright', () => {
    expect(REVISE_RULE).not.toMatch(/free|audio/u);
    for (const target of [FULL, MAIN_IDEA]) {
      const system = systemOf(target);
      expect(system).toContain(
        'Never write about the site, free reading or audio: not a word that the book can be ' +
          'read for free or listened to.',
      );
      expect(system).not.toContain('unless the current text');
    }
  });

  it('REVISE_LENGTH goes to the reviewer only with a non-empty remark and not for brief (В8)', () => {
    for (const [target, remark] of [
      [FULL, 'make it shorter'],
      [SECTION, 'make it shorter'],
      [MAIN_IDEA, 'make it shorter'],
    ] as const) {
      const { system, schema } = reviewOf(target, remark);
      expect(system).toContain('- REVISE_LENGTH:');
      expect(schema).toContain('REVISE_LENGTH');
    }
    for (const [target, remark] of [
      [FULL, null],
      [FULL, '   '],
      [MAIN_IDEA, null],
      [BRIEF, null],
      [BRIEF, 'make it shorter'],
    ] as const) {
      const { system, schema } = reviewOf(target, remark);
      expect(system).not.toContain('REVISE_LENGTH');
      expect(system).toContain('The length is checked elsewhere: do not report it.');
      expect(schema).not.toContain('REVISE_LENGTH');
      expect(schema).toContain('FACT_UNSUPPORTED');
    }
  });

  it('a REVISE_LENGTH of the reviewer where the rule was not given is dropped; other codes stay', () => {
    expect(reviseReviewRemarkKept(FULL, null, true)(lengthRemark)).toBe(false);
    expect(reviseReviewRemarkKept(BRIEF, 'make it shorter', true)(lengthRemark)).toBe(false);
    expect(reviseReviewRemarkKept(FULL, 'make it shorter', true)(lengthRemark)).toBe(true);
    expect(reviseReviewRemarkKept(BRIEF, null, true)(factRemark)).toBe(true);
  });

  it('a text shorter than three sentences: the reviewer does not judge the length even with a remark (U5)', () => {
    for (const target of [FULL, SECTION, MAIN_IDEA]) {
      const { system, schema } = reviewOf(target, 'mention the setting', false);
      expect(system).not.toContain('REVISE_LENGTH');
      expect(system).toContain('The length is checked elsewhere: do not report it.');
      expect(schema).not.toContain('REVISE_LENGTH');
      expect(reviseReviewRemarkKept(target, 'mention the setting', false)(lengthRemark)).toBe(
        false,
      );
      expect(reviseReviewRemarkKept(target, 'mention the setting', false)(factRemark)).toBe(true);
    }
  });
});
