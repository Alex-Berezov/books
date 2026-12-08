import { SeoUsageQueue, type SeoUsageAsk } from './seo-usage.queue';

/** Очередь пересчётов отметок покрытия (`LEGACY-511`): один идущий и один ждущий проход на версию. */
describe('SeoUsageQueue', () => {
  function setup() {
    const passes: Array<{ versionId: string; ask: SeoUsageAsk; finish: () => void }> = [];
    const queue = new SeoUsageQueue(
      (versionId, ask) =>
        new Promise<void>((finish) => {
          passes.push({ versionId, ask, finish });
        }),
    );
    return { queue, passes };
  }
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  it('a request during a pass gets a new pass, the waiting ones share it', async () => {
    const { queue, passes } = setup();
    const ended: string[] = [];
    void queue.push('v1', new Map([['summary', null]])).then(() => ended.push('first'));
    await tick();
    void queue.push('v1', new Map([['summary', null]])).then(() => ended.push('second'));
    void queue.push('v1', new Map([['analysis', null]])).then(() => ended.push('third'));
    await tick();
    expect(passes).toHaveLength(1);
    passes[0].finish();
    await tick();
    expect(ended).toEqual(['first']);
    expect(passes).toHaveLength(2);
    expect(passes[1].ask).toEqual(
      new Map([
        ['summary', null],
        ['analysis', null],
      ]),
    );
    passes[1].finish();
    await tick();
    expect([...ended].sort()).toEqual(['first', 'second', 'third']);
    expect(passes).toHaveLength(2);
  });

  it('versions do not wait for each other', async () => {
    const { queue, passes } = setup();
    void queue.push('v1', 'all');
    void queue.push('v2', 'all');
    await tick();
    expect(passes.map((p) => p.versionId)).toEqual(['v1', 'v2']);
  });

  const keys = (...k: string[]): SeoUsageAsk => new Map([['world_entity', new Set(k)]]);
  const whole: SeoUsageAsk = new Map([['world_entity', null]]);
  it.each<[string, SeoUsageAsk, SeoUsageAsk, SeoUsageAsk]>([
    ['entity keys are united', keys('anna'), keys('olga', 'anna'), keys('anna', 'olga')],
    ['the whole section swallows the keys before it', keys('anna'), whole, whole],
    ['the whole section swallows the keys after it', whole, keys('anna'), whole],
    ['all sections swallow the named ones before them', keys('anna'), 'all', 'all'],
    ['all sections swallow the named ones after them', 'all', keys('anna'), 'all'],
  ])('%s', async (_, first, second, merged) => {
    const { queue, passes } = setup();
    void queue.push('v1', first);
    void queue.push('v1', second);
    await tick();
    expect(passes).toHaveLength(1);
    expect(passes[0].ask).toEqual(merged);
  });

  it('drain waits for the passes added meanwhile; a finished version leaves no record', async () => {
    const { queue, passes } = setup();
    void queue.push('v1', 'all');
    await tick();
    let drained = false;
    const drain = queue.drain().then(() => (drained = true));
    void queue.push('v1', 'all');
    passes[0].finish();
    await tick();
    expect(drained).toBe(false);
    passes[1].finish();
    await drain;
    const { waiting, last } = queue as unknown as Record<'waiting' | 'last', Map<string, unknown>>;
    expect([waiting.size, last.size]).toEqual([0, 0]);
  });
});
