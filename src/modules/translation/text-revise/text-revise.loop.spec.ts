import { reviseLoopInput } from './text-revise.loop';
import { ReviseTarget } from './text-revise.data';

jest.mock('./text-revise.sources', () => ({
  ...jest.requireActual<object>('./text-revise.sources'),
  storedAnalysis: jest.fn(() => Promise.resolve({})),
  reviseSupport: jest.fn(() => Promise.resolve('none')),
  pageBuilder: jest.fn(() => Promise.resolve(() => ({ pages: [] }))),
  characterNames: jest.fn(() => []),
}));
jest.mock('../summary-write/summary-sources', () => ({
  ...jest.requireActual<object>('../summary-write/summary-sources'),
  savedFull: jest.fn(() => Promise.resolve(null)),
}));

/**
 * Вход цикла качества (`F10-1a` п.6): `longText` в запросе проверяющей - от текста цели на старте;
 * правило `REVISE_LENGTH` ей даётся только при замечании и тексте от трёх предложений.
 */
const FULL: ReviseTarget = { kind: 'summary', part: 'full' };
const html = (n: number) =>
  `<p>${Array.from({ length: n }, (_, i) => `Sentence number ${i + 1} stays here.`).join(' ')}</p>`;

async function reviewSystem(
  before: string,
  remark: string | null,
  after = before,
): Promise<string> {
  const input = await reviseLoopInput(
    {
      prisma: {} as never,
      seoUsage: { pagesCoverage: jest.fn(() => Promise.resolve(null)) } as never,
    },
    'v1',
    'en',
    { target: FULL, before, remark, keywords: null },
  );
  return input.review(after).messages[0].content;
}

describe('reviseLoopInput (F10-1a п.6)', () => {
  it('замечание и текст от трёх предложений - проверяющей дано правило длины', async () => {
    expect(await reviewSystem(html(5), 'Make it livelier')).toContain('- REVISE_LENGTH:');
  });

  it('длина судится от текста на старте, а не от ответа: правка до двух предложений - правило есть', async () => {
    expect(await reviewSystem(html(5), 'Make it livelier', html(1))).toContain('- REVISE_LENGTH:');
  });

  it('короткий текст с замечанием - длину проверяющая не судит', async () => {
    expect(await reviewSystem(html(2), 'Make it livelier')).not.toContain('- REVISE_LENGTH:');
  });

  it('без замечания длину судит код, не проверяющая', async () => {
    expect(await reviewSystem(html(5), null)).not.toContain('- REVISE_LENGTH:');
  });
});
