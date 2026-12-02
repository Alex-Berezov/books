import type { SeoVolumeTier } from '@prisma/client';

/** Доля `high` в измеренном ядре и её нижняя граница (`product.md` §2). */
const HIGH_SHARE = 0.1;
const HIGH_MIN = 3;
/** `mid` — до 50-го процентиля по рангу (решение `F09 | F09-4` Q4). */
const MID_SHARE = 0.5;

/**
 * Группы частоты измеренных строк ядра по рангу (`tech.md` §2, решение `F09 | F09-4` Q4): `high` —
 * верхние max(3, ⌈10 %⌉), `mid` — дальше до ⌈50 %⌉, `low` — остальные; ничья на границе уходит
 * в верхнюю группу; частота 0 — всегда `low`. Результат — по порядку входа.
 */
export function measuredTiers(volumes: readonly number[]): SeoVolumeTier[] {
  const n = volumes.length;
  if (n === 0) return [];
  const sorted = [...volumes].sort((a, b) => b - a);
  const highCount = Math.min(n, Math.max(HIGH_MIN, Math.ceil(n * HIGH_SHARE)));
  const midCount = Math.min(n, Math.max(highCount, Math.ceil(n * MID_SHARE)));
  const highFloor = sorted[highCount - 1];
  const midFloor = sorted[midCount - 1];
  return volumes.map((v) => {
    if (v === 0) return 'low';
    if (v >= highFloor) return 'high';
    if (v >= midFloor) return 'mid';
    return 'low';
  });
}
