import { describe, expect, it } from 'vitest';
import { chainUnderlying, contractSymbol } from '../src/components/OptionChain.tsx';

describe('option chain helpers', () => {
  it.each([
    ['QQQ', 'QQQ'],
    ['aapl', 'AAPL'],
    ['^GSPC', 'SPX'],
    ['^NDX', 'NDX'],
    ['O:QQQ261218C00640000', 'QQQ'],
    ['O:QQQ1261218C00600000', 'QQQ'],
    ['O:SPXW261218P06000000', 'SPX'],
    ['AAPL 12/18/26 330C', 'AAPL'],
    ['BRK.B 1/16/27 500P', 'BRK.B'],
  ])('opens the chain for %s on %s', (symbol, u) => expect(chainUnderlying(symbol)).toBe(u));

  it('picks a contract as the symbol box writes it', () => {
    const row = { strike: 640, root: 'QQQ', standard: true, call: 'O:QQQ261218C00640000', put: 'O:QQQ261218P00640000' };
    expect(contractSymbol(row, '2026-12-18', 'call')).toBe('QQQ 12/18/26 640C');
    expect(contractSymbol({ ...row, root: 'QQQ1', strike: 204.78, standard: false }, '2026-12-18', 'put')).toBe('QQQ1 12/18/26 204.78P');
  });
});
