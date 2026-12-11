import { numbersOf, numberValues, supportedNumbers } from './numbers';

/** Числа текста: `numbersOf` — как записаны («Write FAQ»), `numberValues` — по значению (мета, `F09-9` п.8). */
describe('numbers of a text', () => {
  it.each([
    ['В 1859.', ['1859']],
    ['1,000 и 2.5', ['1,000', '2.5']],
    ['1859-го, глава 3', ['1859', '3']],
    ['без чисел', []],
  ])('numbersOf(%s): as written', (text, expected) => {
    expect(numbersOf(text)).toEqual(expected);
  });

  it.each([
    ['20,000 leagues', ['20000']],
    ['20.000 leguas', ['20000']],
    ['20 000 лье', ['20000']],
    ['20\u00a0000 лье', ['20000']],
    ['20\u202f000 lieues', ['20000']],
    ['20000 лье', ['20000']],
    ['1 000 000', ['1000000']],
    ['вышел 12.06.1859', ['12', '6', '1859']],
    ['1859,1860', ['1859', '1860']],
    ['1859, 1860', ['1859', '1860']],
    ['2,5 и 2.5', ['2.5', '2.5']],
    ['1859 100', ['1859', '100']],
  ])('numberValues(%s): by value', (text, expected) => {
    expect(numberValues(text)).toEqual(expected);
  });

  it.each([
    ['в главе 12 300 воинов', ['12300', '12', '300']],
    ['20,000 leagues', ['20000', '20,000']],
    ['06.12.1859', ['6', '12', '1859', '6.12.1859']],
  ])('supportedNumbers(%s): neighbours stand apart as well', (text, expected) => {
    expect(supportedNumbers(text)).toEqual(expected);
  });
});
