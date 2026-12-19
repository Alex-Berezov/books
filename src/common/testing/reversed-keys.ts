/**
 * Тот же JSON с обратным порядком ключей на каждом уровне (массивы - в прежнем порядке): так
 * выглядит объект, прочитанный из jsonb, рядом с тем же объектом из памяти. Для спек, которые
 * требуют, чтобы запрос к модели не зависел от порядка ключей (`T247`).
 */
export function reversedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversedKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .reverse()
        .map(([k, v]) => [k, reversedKeys(v)]),
    );
  }
  return value;
}
