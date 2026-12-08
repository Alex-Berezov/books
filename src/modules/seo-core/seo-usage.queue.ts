import type { SeoUsageTarget } from './seo-usage.service';

/**
 * Что пересчитать за проход: все разделы версии или названные. У раздела — ключи сущностей
 * (`world_entity`), `null` — раздел целиком.
 */
export type SeoUsageAsk = 'all' | ReadonlyMap<SeoUsageTarget, ReadonlySet<string> | null>;

type Pass = { ask: SeoUsageAsk; done: Promise<void> };

/**
 * Очередь пересчётов отметок покрытия в процессе (`LEGACY-511`): на версию один идущий проход и
 * один ждущий. Запрос, пришедший до старта прохода, вливается в ждущий; пришедший во время
 * прохода получает новый — идущий мог прочитать текст до правки. `run` отказов не бросает: сбой
 * он пишет в лог сам.
 */
export class SeoUsageQueue {
  private readonly waiting = new Map<string, Pass>();
  /** Последний проход версии, идущий или ждущий; кончился — записи нет. */
  private readonly last = new Map<string, Promise<void>>();

  constructor(private readonly run: (versionId: string, ask: SeoUsageAsk) => Promise<void>) {}

  /** Итог — конец прохода, в который попал запрос. */
  push(versionId: string, ask: SeoUsageAsk): Promise<void> {
    const waiting = this.waiting.get(versionId);
    if (waiting) {
      waiting.ask = mergeAsks(waiting.ask, ask);
      return waiting.done;
    }
    const before = this.last.get(versionId) ?? Promise.resolve();
    const pass: Pass = { ask, done: before };
    pass.done = before
      .then(() => {
        this.waiting.delete(versionId);
        return this.run(versionId, pass.ask);
      })
      .finally(() => {
        if (this.last.get(versionId) === pass.done) this.last.delete(versionId);
      });
    this.waiting.set(versionId, pass);
    this.last.set(versionId, pass.done);
    return pass.done;
  }

  /** Ждёт все проходы, включая добавленные за время ожидания. */
  async drain(): Promise<void> {
    while (this.last.size > 0) await Promise.all(this.last.values());
  }
}

/** Объединение запросов: «все разделы» поглощают названные, «раздел целиком» — список ключей. */
function mergeAsks(a: SeoUsageAsk, b: SeoUsageAsk): SeoUsageAsk {
  if (a === 'all' || b === 'all') return 'all';
  const out = new Map(a);
  for (const [target, keys] of b) {
    const had = out.get(target);
    out.set(target, had === undefined ? keys : had && keys ? new Set([...had, ...keys]) : null);
  }
  return out;
}
