/**
 * Числа текста (год, тираж, номер) — с разделителями разрядов и дробной части: `1,000`, `2.5`
 * одно число, а не два. Знак после последней цифры (`1859.`) в число не входит. Слова-числа код
 * не видит. Как записаны — для «Write FAQ»; по значению — `numberValues`.
 */
export const numbersOf = (text: string): string[] => text.match(/\d+(?:[.,]\d+)*/g) ?? [];

/** Разряды через пробел (обычный, неразрывный, узкий): `20 000`. */
const SPACED_THOUSANDS = /(?<!\d)\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?!\d)/g;
/** Разряды через точку или запятую: `20,000`, `1.000.000`. */
const GROUPED_THOUSANDS = /^\d{1,3}(?:[.,]\d{3})+$/;

/** Без ведущих нулей: «06.12.1859» и «6 декабря» — один день. */
const unpadded = (n: string): string => n.replace(/^0+(?=\d)/, '');

/**
 * Значения чисел текста для сверки «есть в опоре»: запись не различается — `20,000`, `20 000`
 * и `20000` одно число, дробь — с точкой. Составная запись с годом (`12.06.1859`, `1859,1860`) —
 * её части по отдельности: год даты — свой факт.
 */
export const numberValues = (text: string): string[] =>
  numbersOf(text.replace(SPACED_THOUSANDS, (n) => n.replace(/\D/g, '')))
    .flatMap((n) => {
      if (GROUPED_THOUSANDS.test(n)) return [n.replace(/\D/g, '')];
      const parts = n.split(/[.,]/);
      return parts.length > 1 && parts.some((p) => p.length >= 4) ? parts : [parts.join('.')];
    })
    .map(unpadded);

/**
 * Значения чисел опоры: вдобавок соседние числа порознь — «в главе 12 300 воинов» это и `12300`,
 * и `12` с `300`. Опора неоднозначна в пользу ответа: ложный отказ стоит трёх оплаченных попыток.
 */
export const supportedNumbers = (text: string): string[] => [
  ...numberValues(text),
  ...numbersOf(text).map(unpadded),
];
