import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Language } from '@prisma/client';
import { createPrivateKey } from 'node:crypto';
import { isRecord } from '../../../shared/prisma/json-record.util';
import { hasSeoRegion } from '../regions';

export interface DataForSeoCredentials {
  login: string;
  password: string;
}

export interface GscCredentials {
  clientEmail: string;
  privateKey: string;
  /** Свойство Search Console: `sc-domain:bibliaris.com` или `https://bibliaris.com/`. */
  siteUrl: string;
}

/** Источник частоты ядра (`SeoCore.volumeSource`): мерил DataForSEO или оценила модель (Q1). */
export type SeoVolumeSource = 'dataforseo' | 'estimate';

/** Состояние источников ядра для вкладки «SEO» (решение `F09 | F09-4` Q1): только факт, без значений. */
export interface SeoProvidersState {
  volume: SeoVolumeSource;
  gsc: boolean;
}

/** Значение переменной без пробелов по краям; пустое — `null` (как у `LlmConfig`). */
const filled = (value: string | undefined): string | null => value?.trim() || null;

/**
 * Окружение провайдеров частоты (`F09-4`, `features/F09-seo-core/tech.md` §5) по образцу `LlmConfig`:
 * читается на каждый вызов, пустая строка — «выключено» так же, как отсутствие переменной.
 * Без пары `DATAFORSEO_LOGIN`/`DATAFORSEO_PASSWORD` частота — оценка модели; без
 * `GSC_SERVICE_ACCOUNT_JSON` и `GSC_SITE_URL` строк GSC нет.
 *
 * 🔴 Значения наружу уходят только в заголовок запроса к своему API (Basic у DataForSEO, подпись
 * JWT у Google). Ни в журнал, ни в ответ ручки, ни в данные хода. Битый JSON ключа — «выключено»
 * с одной строкой в журнале **без** текста ошибки (сообщение `SyntaxError` несёт кусок входа) —
 * одной на значение ключа, а не на каждое чтение вкладки.
 */
@Injectable()
export class SeoProvidersConfig {
  private readonly logger = new Logger(SeoProvidersConfig.name);
  /** Битый ключ, о котором уже предупредили: вкладка читает состояние на каждом опросе. */
  private warnedKey: string | null = null;
  /** Разобранный ключ по его значению: разбор PEM — на смену значения, а не на каждый опрос вкладки. */
  private parsed: { raw: string; siteUrl: string; result: GscCredentials | null } | null = null;

  constructor(private readonly config: ConfigService) {}

  dataForSeo(): DataForSeoCredentials | null {
    const login = filled(this.config.get<string>('DATAFORSEO_LOGIN'));
    const password = filled(this.config.get<string>('DATAFORSEO_PASSWORD'));
    return login && password ? { login, password } : null;
  }

  /**
   * Ключи DataForSEO для языка версии — единственное место решения «спрашивать ли DataForSEO»: язык
   * без региона (`ru`, решение `F09 | F09-9` 12.12.2026) получает `null`, как без ключей.
   */
  dataForSeoFor(language: Language): DataForSeoCredentials | null {
    return hasSeoRegion(language) ? this.dataForSeo() : null;
  }

  gsc(): GscCredentials | null {
    const raw = filled(this.config.get<string>('GSC_SERVICE_ACCOUNT_JSON'));
    const siteUrl = filled(this.config.get<string>('GSC_SITE_URL'));
    if (!raw || !siteUrl) return null;
    if (this.parsed?.raw === raw && this.parsed.siteUrl === siteUrl) return this.parsed.result;
    const result = this.parseGsc(raw, siteUrl);
    this.parsed = { raw, siteUrl, result };
    return result;
  }

  private parseGsc(raw: string, siteUrl: string): GscCredentials | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.warnOnce(raw, 'GSC_SERVICE_ACCOUNT_JSON is not valid JSON: GSC is off');
      return null;
    }
    const key = (isRecord(parsed) ? parsed : {}) as {
      client_email?: unknown;
      private_key?: unknown;
    };
    if (
      typeof key.client_email !== 'string' ||
      typeof key.private_key !== 'string' ||
      key.client_email.trim() === '' ||
      key.private_key.trim() === ''
    ) {
      this.warnOnce(raw, 'GSC_SERVICE_ACCOUNT_JSON has no client_email or private_key: GSC is off');
      return null;
    }
    try {
      // Не PEM — подпись JWT упала бы на каждом «Continue» общей ошибкой шага (ревью круг 2).
      createPrivateKey(key.private_key);
    } catch {
      this.warnOnce(raw, 'GSC_SERVICE_ACCOUNT_JSON private_key is not a valid key: GSC is off');
      return null;
    }
    return { clientEmail: key.client_email.trim(), privateKey: key.private_key, siteUrl };
  }

  private warnOnce(raw: string, message: string): void {
    if (this.warnedKey === raw) return;
    this.warnedKey = raw;
    this.logger.warn(message);
  }

  /**
   * Источники для шапки вкладки. С языком версии: язык без региона DataForSEO (`ru`, решение
   * `F09 | F09-9` 12.12.2026) — `estimate`, хоть ключи и есть.
   */
  state(language: Language): SeoProvidersState {
    return {
      volume: this.dataForSeoFor(language) ? 'dataforseo' : 'estimate',
      gsc: this.gsc() !== null,
    };
  }
}
