import type { Language } from '@prisma/client';
import { isFreeOnSite, type VersionTraits } from '../../book/version-traits';
import { stripHtml } from '../utils/stripHtml';
import { truncateMeta } from '../utils/truncateMeta';

export interface BookMetaData {
  title: string;
  author: string;
  description?: string | null;
  language: Language;
  /** Что версия даёт на сайте: шаблон обещает только это (README `F09` D9, решение `F09 | F09-9 п.7b` 8). */
  traits: VersionTraits;
}

/** Что можно взять на сайте: чтение и слушание (с ними «бесплатно»), иначе — ничего. */
type Access = 'both' | 'read' | 'listen' | 'none';
/** Что ещё есть у книги на сайте: пересказ и анализ. */
type Extras = 'both' | 'summary' | 'analysis' | 'none';

interface MetaPhrases {
  title: (t: string, a: string) => string;
  /** Хвост заголовка по доступу; у `none` хвоста нет. */
  titleTail: Record<Exclude<Access, 'none'>, string>;
  /** Последняя часть заголовка (только у en, как было). */
  brand: string;
  lead: Record<Access, (t: string, a: string) => string>;
  extras: Record<Exclude<Extras, 'none'>, string>;
}

/** `Record<Language, …>` без ветки по умолчанию (`LEGACY-317`): новый язык — ошибка сборки, а не английский. */
const PHRASES: Record<Language, MetaPhrases> = {
  en: {
    title: (t, a) => `${t} by ${a}`,
    titleTail: { both: 'Read & Listen Free', read: 'Read Online Free', listen: 'Listen Free' },
    brand: ' | Bibliaris',
    lead: {
      both: (t, a) => `Read and listen to ${t} by ${a} online for free.`,
      read: (t, a) => `Read ${t} by ${a} online for free.`,
      listen: (t, a) => `Listen to the audiobook of ${t} by ${a} for free.`,
      none: (t, a) => `${t} by ${a} on Bibliaris.`,
    },
    extras: {
      both: 'Read a short summary and an analysis of the book on Bibliaris.',
      summary: 'Read a short summary of the book on Bibliaris.',
      analysis: 'Read an analysis of the book on Bibliaris.',
    },
  },
  ru: {
    title: (t, a) => `${t} — ${a}`,
    titleTail: {
      both: 'Читать и слушать бесплатно',
      read: 'Читать онлайн бесплатно',
      listen: 'Слушать бесплатно',
    },
    brand: '',
    lead: {
      both: (t, a) => `Читайте и слушайте «${t}» ${a} онлайн бесплатно.`,
      read: (t, a) => `Читайте «${t}» ${a} онлайн бесплатно.`,
      listen: (t, a) => `Слушайте аудиокнигу «${t}» ${a} бесплатно.`,
      none: (t, a) => `«${t}» ${a} на Bibliaris.`,
    },
    extras: {
      both: 'Краткое содержание и анализ книги на Bibliaris.',
      summary: 'Краткое содержание книги на Bibliaris.',
      analysis: 'Анализ книги на Bibliaris.',
    },
  },
  es: {
    title: (t, a) => `${t} de ${a}`,
    titleTail: {
      both: 'Leer y escuchar gratis',
      read: 'Leer online gratis',
      listen: 'Escuchar gratis',
    },
    brand: '',
    lead: {
      both: (t, a) => `Lee y escucha ${t} de ${a} gratis en línea.`,
      read: (t, a) => `Lee ${t} de ${a} gratis en línea.`,
      listen: (t, a) => `Escucha el audiolibro de ${t} de ${a} gratis.`,
      none: (t, a) => `${t} de ${a} en Bibliaris.`,
    },
    extras: {
      both: 'Lee un resumen corto y un análisis del libro en Bibliaris.',
      summary: 'Lee un resumen corto del libro en Bibliaris.',
      analysis: 'Lee un análisis del libro en Bibliaris.',
    },
  },
  pt: {
    title: (t, a) => `${t} de ${a}`,
    titleTail: { both: 'Ler e ouvir grátis', read: 'Ler online grátis', listen: 'Ouvir grátis' },
    brand: '',
    lead: {
      both: (t, a) => `Leia e ouça ${t} de ${a} online gratuitamente.`,
      read: (t, a) => `Leia ${t} de ${a} online gratuitamente.`,
      listen: (t, a) => `Ouça o audiolivro de ${t} de ${a} gratuitamente.`,
      none: (t, a) => `${t} de ${a} no Bibliaris.`,
    },
    extras: {
      both: 'Leia um resumo curto e uma análise do livro no Bibliaris.',
      summary: 'Leia um resumo curto do livro no Bibliaris.',
      analysis: 'Leia uma análise do livro no Bibliaris.',
    },
  },
  fr: {
    title: (t, a) => `${t} de ${a}`,
    titleTail: {
      both: 'Lire et écouter gratuitement',
      read: 'Lire en ligne gratuitement',
      listen: 'Écouter gratuitement',
    },
    brand: '',
    lead: {
      both: (t, a) => `Lisez et écoutez ${t} de ${a} gratuitement en ligne.`,
      read: (t, a) => `Lisez ${t} de ${a} gratuitement en ligne.`,
      listen: (t, a) => `Écoutez le livre audio de ${t} de ${a} gratuitement.`,
      none: (t, a) => `${t} de ${a} sur Bibliaris.`,
    },
    extras: {
      both: 'Lisez un résumé court et une analyse du livre sur Bibliaris.',
      summary: 'Lisez un résumé court du livre sur Bibliaris.',
      analysis: 'Lisez une analyse du livre sur Bibliaris.',
    },
  },
};

function accessOf(traits: VersionTraits): Access {
  if (!isFreeOnSite(traits)) return 'none';
  if (traits.hasReader && traits.hasAudio) return 'both';
  return traits.hasReader ? 'read' : 'listen';
}

function extrasOf(traits: VersionTraits): Extras {
  if (traits.hasSummary && traits.hasAnalysis) return 'both';
  if (traits.hasSummary) return 'summary';
  return traits.hasAnalysis ? 'analysis' : 'none';
}

/**
 * Мета страницы книги без меты из ядра (`seo.metaTitle` пуст). Обещает только то, что у версии есть
 * (README `F09` D9, решение `F09 | F09-9 п.7b` 8): «бесплатно» и «читать» — при читалке, «слушать» и
 * «аудиокнига» — при аудио, пересказ и анализ — когда они есть; персонажи, темы, цитаты и главы — нет.
 */
export function generateBookMeta(data: BookMetaData): { title: string; description: string } {
  const { title, author, description, language, traits } = data;
  const phrases = PHRASES[language];
  const access = accessOf(traits);
  const extras = extrasOf(traits);

  const tail = access === 'none' ? '' : ` | ${phrases.titleTail[access]}`;
  const metaTitle = `${phrases.title(title, author)}${tail}${phrases.brand}`;
  // Ни чтения, ни слушания: «на Bibliaris» уже несёт фраза о пересказе и анализе, если она есть.
  const lead =
    access === 'none' && extras !== 'none'
      ? `${phrases.title(title, author)}.`
      : phrases.lead[access](title, author);
  const metaDesc = description
    ? stripHtml(description)
    : [lead, extras === 'none' ? '' : phrases.extras[extras]].filter((s) => s !== '').join(' ');

  return {
    title: truncateMeta(metaTitle, 65),
    description: truncateMeta(metaDesc, 160),
  };
}
