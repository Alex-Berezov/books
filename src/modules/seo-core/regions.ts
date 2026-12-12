import type { Language } from '@prisma/client';

/** Регион частоты DataForSEO: код места и языка Google Ads / DataForSEO Labs. */
export interface SeoRegion {
  /** Для журнала и подписи: страна региона. */
  country: string;
  locationCode: number;
  languageCode: string;
}

/**
 * Регионы частоты по языку версии (`F09-4`, U7 в `features/F09-seo-core/README.md`): язык с двумя
 * регионами — частота суммой; подсказки — только по первому региону (решение `F09 | F09-4` Q3).
 * Список правится здесь, без миграции. Коды мест — справочник `locations` DataForSEO (сверить
 * на живой проверке с ключами). Регион без данных отвечает ошибкой задачи: при ответе другого
 * региона того же куска частота — сумма ответивших с пометкой места (решение `F09 | F09-4 круг 2` V2).
 * Язык без регионов DataForSEO не спрашивает вовсе: частота — оценка модели. Так у `ru` — Россию
 * DataForSEO не обслуживает ни в одном сервисе (задача отвечает 40501), решение `F09 | F09-9` 12.12.2026.
 */
export const SEO_REGIONS: Readonly<Record<Language, readonly SeoRegion[]>> = {
  ru: [],
  en: [{ country: 'United States', locationCode: 2840, languageCode: 'en' }],
  es: [
    { country: 'Spain', locationCode: 2724, languageCode: 'es' },
    { country: 'Mexico', locationCode: 2484, languageCode: 'es' },
  ],
  fr: [{ country: 'France', locationCode: 2250, languageCode: 'fr' }],
  pt: [
    { country: 'Brazil', locationCode: 2076, languageCode: 'pt' },
    { country: 'Portugal', locationCode: 2620, languageCode: 'pt' },
  ],
};

/** Есть ли у языка регион DataForSEO: нет — подсказки и частота пропускаются, как без ключей. */
export const hasSeoRegion = (language: Language): boolean => SEO_REGIONS[language].length > 0;
