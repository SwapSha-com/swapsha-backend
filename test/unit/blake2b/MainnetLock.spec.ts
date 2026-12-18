import {
  checkFreshPrice,
  checkSwapsAllowed,
  mainnetLockReason,
  operatorPauseReason,
  priceReason,
  setMainnetLock,
  setOperatorPause,
  setPriceGate,
  swapsStatus,
  swapsTurnedDownReason,
} from '../../../lib/blake2b/MainnetLock';

describe('MainnetLock', () => {
  afterEach(() => {
    delete process.env.SWAPSHA_ALLOW_MAINNET;
    setMainnetLock([]);
    setOperatorPause(false);
    setPriceGate(undefined);
  });

  test.each([
    'regtest',
    'bitcoinRegtest',
    'testnet',
    'testnet4',
    'bitcoinTestnet',
  ])('leaves swaps on for %s', (network) => {
    expect(
      mainnetLockReason([
        { symbol: 'BTC', network },
        { symbol: 'SHA256', network },
      ]),
    ).toBeUndefined();
  });

  test.each(['mainnet', 'bitcoinMainnet', 'bitcoin'])(
    'turns swaps down for %s',
    (network) => {
      expect(
        mainnetLockReason([
          { symbol: 'BTC', network },
          { symbol: 'SHA256', network: 'regtest' },
        ]),
      ).toEqual(
        `New swaps are turned down on this SwapSha: its operator has not turned on swaps with real coins (BTC (${network}) is on mainnet or an unknown network)`,
      );
    },
  );

  test('names every currency on mainnet', () => {
    expect(
      mainnetLockReason([
        { symbol: 'BTC', network: 'mainnet' },
        { symbol: 'SHA256', network: 'mainnet' },
      ]),
    ).toContain('(BTC (mainnet), SHA256 (mainnet) are on mainnet');
  });

  test('fails closed on a network name it cannot read', () => {
    expect(
      mainnetLockReason([{ symbol: 'BTC', network: 'bitcoinMoon' }]),
    ).toContain('(BTC (bitcoinMoon) is on mainnet or an unknown network)');
  });

  test('SWAPSHA_ALLOW_MAINNET=1 lifts it (Phase 5)', () => {
    process.env.SWAPSHA_ALLOW_MAINNET = '1';
    expect(
      mainnetLockReason([{ symbol: 'BTC', network: 'mainnet' }]),
    ).toBeUndefined();
  });

  test('any other value of SWAPSHA_ALLOW_MAINNET does not', () => {
    process.env.SWAPSHA_ALLOW_MAINNET = 'true';
    expect(
      mainnetLockReason([{ symbol: 'BTC', network: 'mainnet' }]),
    ).toBeDefined();
  });

  test('checkSwapsAllowed throws while the lock is set', () => {
    expect(setMainnetLock([{ symbol: 'BTC', network: 'mainnet' }])).toBe(
      swapsTurnedDownReason(),
    );
    expect(() => checkSwapsAllowed()).toThrow('New swaps are turned down');

    setMainnetLock([{ symbol: 'BTC', network: 'regtest' }]);
    expect(swapsTurnedDownReason()).toBeUndefined();
    expect(() => checkSwapsAllowed()).not.toThrow();
  });

  describe('operator pause (A3c)', () => {
    test('turns new swaps down', () => {
      expect(setOperatorPause(true)).toEqual(operatorPauseReason);
      expect(swapsTurnedDownReason()).toEqual(operatorPauseReason);
      expect(() => checkSwapsAllowed()).toThrow(
        'New swaps are paused by the operator',
      );
    });

    test('lets a step of an existing swap through', () => {
      setOperatorPause(true);
      expect(() => checkSwapsAllowed(true)).not.toThrow();
    });

    test('the mainnet lock does not let it through', () => {
      setMainnetLock([{ symbol: 'BTC', network: 'mainnet' }]);
      expect(() => checkSwapsAllowed(true)).toThrow(
        'New swaps are turned down',
      );
    });

    test('names both reasons when both apply', () => {
      setMainnetLock([{ symbol: 'BTC', network: 'mainnet' }]);
      setOperatorPause(true);
      const turnedDown = swapsTurnedDownReason()!;
      expect(turnedDown).toContain(
        'its operator has not turned on swaps with real coins',
      );
      expect(turnedDown).toContain(operatorPauseReason);
    });

    test('lifting it lets new swaps through', () => {
      setOperatorPause(true);
      expect(setOperatorPause(false)).toBeUndefined();
      expect(swapsTurnedDownReason()).toBeUndefined();
      expect(() => checkSwapsAllowed()).not.toThrow();
    });
  });

  describe('the price gate (D72, D74)', () => {
    const stale =
      'New swaps are paused: the last market price from xbt.live is 6 minutes old; swaps already made carry on';

    test('is not there until it is set', () => {
      expect(priceReason()).toBeUndefined();
      expect(swapsTurnedDownReason()).toBeUndefined();
      expect(() => checkSwapsAllowed()).not.toThrow();
      expect(() => checkFreshPrice()).not.toThrow();
    });

    test('is asked each time, so swaps stop and start with the price', () => {
      let reason: string | undefined = undefined;
      setPriceGate(() => reason);

      expect(() => checkSwapsAllowed()).not.toThrow();
      expect(() => checkFreshPrice()).not.toThrow();

      reason = stale;
      expect(priceReason()).toEqual(stale);
      expect(swapsTurnedDownReason()).toEqual(stale);
      expect(() => checkSwapsAllowed()).toThrow(stale);
      expect(() => checkFreshPrice()).toThrow(stale);

      reason = undefined;
      expect(() => checkSwapsAllowed()).not.toThrow();
      expect(() => checkFreshPrice()).not.toThrow();
    });

    test('lets a step of a swap made earlier through, but not a new quote', () => {
      setPriceGate(() => stale);

      expect(() => checkSwapsAllowed(true)).not.toThrow();
      expect(() => checkFreshPrice()).toThrow(stale);
    });

    test('is one reason among the others', () => {
      setOperatorPause(true);
      setPriceGate(() => stale);

      expect(swapsTurnedDownReason()).toEqual(
        `${operatorPauseReason}. ${stale}`,
      );

      // The operator's pause alone does not stop a new quote
      setPriceGate(undefined);
      expect(() => checkFreshPrice()).not.toThrow();
      expect(() => checkSwapsAllowed()).toThrow(operatorPauseReason);
    });
  });

  // Dec 18: what the swap page is told, for its alert and its button
  describe('the status for the swap page', () => {
    test('open when nothing turns swaps down', () => {
      expect(swapsStatus()).toEqual({ open: true });
    });

    test('names the first kind of reason: off, then paused, then the price', () => {
      setPriceGate(() => 'no price');
      expect(swapsStatus()).toEqual({ open: false, why: 'price' });

      setOperatorPause(true);
      expect(swapsStatus()).toEqual({ open: false, why: 'paused' });

      setMainnetLock([{ symbol: 'BTC', network: 'mainnet' }]);
      expect(swapsStatus()).toEqual({ open: false, why: 'off' });
    });

    test('a refusal reads in plain words, with no project shorthand', () => {
      const text = mainnetLockReason([{ symbol: 'BTC', network: 'mainnet' }])!;
      expect(text).not.toMatch(/Phase|Blueprint|D\d/);
    });
  });
});
