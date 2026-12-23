import {
  QUOTE_MINUTES,
  quoteLateMinutes,
} from '../../../lib/blake2b/QuoteDeadline';

// The second reviewer's finding A; the operator's choice of Dec 22
describe('QuoteDeadline', () => {
  const made = Date.UTC(2026, 11, 22, 20, 0, 0);
  const at = (minutes: number) => made + minutes * 60_000;

  test('a quote stands for 20 minutes', () => {
    expect(QUOTE_MINUTES).toEqual(20);
  });

  test('in time up to and at 20 minutes', () => {
    expect(quoteLateMinutes(made, at(0))).toBeUndefined();
    expect(quoteLateMinutes(made, at(19.9))).toBeUndefined();
    expect(quoteLateMinutes(made, at(20))).toBeUndefined();
  });

  test('late by whole minutes, at least one', () => {
    expect(quoteLateMinutes(made, at(20.1))).toEqual(1);
    expect(quoteLateMinutes(made, at(26.5))).toEqual(6);
    expect(quoteLateMinutes(new Date(made), at(80))).toEqual(60);
    expect(quoteLateMinutes(new Date(made).toISOString(), at(30))).toEqual(10);
  });

  test('no time of making, no deadline', () => {
    expect(quoteLateMinutes(undefined, at(500))).toBeUndefined();
    expect(quoteLateMinutes('not a date', at(500))).toBeUndefined();
  });
});
