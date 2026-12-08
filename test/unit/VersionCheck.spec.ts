import VersionCheck from '../../lib/VersionCheck';
import ChainClient from '../../lib/chain/ChainClient';
import LndClient from '../../lib/lightning/LndClient';
import ClnClient from '../../lib/lightning/cln/ClnClient';

describe('VersionCheck', () => {
  test('should check version of chain clients', () => {
    const symbol = 'BTC';
    const limits = VersionCheck['versionLimits'][ChainClient.serviceName];

    let unsupportedVersion = (limits.minimal as number) - 1;
    expect(() =>
      VersionCheck.checkChainClientVersion(symbol, unsupportedVersion),
    ).toThrow(
      `unsupported BTC Core version: ${unsupportedVersion}; min version ${limits.minimal}; max version ${limits.maximal}`,
    );

    unsupportedVersion = (limits.maximal as number) + 1;
    expect(() =>
      VersionCheck.checkChainClientVersion(symbol, unsupportedVersion),
    ).toThrow(
      `unsupported BTC Core version: ${unsupportedVersion}; min version ${limits.minimal}; max version ${limits.maximal}`,
    );

    expect(() =>
      VersionCheck.checkChainClientVersion(symbol, limits.maximal as number),
    ).not.toThrow();
    expect(() =>
      VersionCheck.checkChainClientVersion(symbol, limits.minimal as number),
    ).not.toThrow();
  });

  test.each([
    ['Knots 29.5 (BLAKE2b, Bitcoin Knots on StartOS)', 290500],
    ['Knots-sha256 31.2 (the SHA-256 Companion until Nov 30)', 310200],
    ['Knots-sha256 32.1 (the SHA-256 Companion since Nov 30)', 320100],
  ])('accepts SwapSha node %s', (_, version) => {
    expect(() =>
      VersionCheck.checkChainClientVersion('BTC', version),
    ).not.toThrow();
  });

  test('still refuses a chain client newer than 32.1', () => {
    expect(() =>
      VersionCheck.checkChainClientVersion('SHA256', 320200),
    ).toThrow('unsupported SHA256 Core version: 320200');
  });

  test('accepts the Lightning Fork release on the Start9', () => {
    expect(() =>
      VersionCheck.checkLightningVersion(
        LndClient.serviceName,
        'BTC',
        '0.21.8-beta-blake2b.24.6 commit=v0.21.8-beta-blake2b.24.6',
      ),
    ).not.toThrow();
  });

  test('should check version of LND clients', () => {
    const symbol = 'BTC';
    const limits = VersionCheck['versionLimits'][LndClient.serviceName];

    expect(() =>
      VersionCheck.checkLightningVersion(
        LndClient.serviceName,
        symbol,
        '0.10.4-beta',
      ),
    ).toThrow(
      `unsupported BTC LND version: 0.10.4-beta; min version ${limits.minimal}; max version ${limits.maximal}`,
    );

    const maxThrowVersion = `0.${
      Number((limits.maximal as string).split('.')[1]) + 1
    }.0-beta`;
    expect(() =>
      VersionCheck.checkLightningVersion(
        LndClient.serviceName,
        symbol,
        maxThrowVersion,
      ),
    ).toThrow(
      `unsupported BTC LND version: ${maxThrowVersion}; min version ${limits.minimal}; max version ${limits.maximal}`,
    );

    expect(() =>
      VersionCheck.checkLightningVersion(
        LndClient.serviceName,
        symbol,
        limits.maximal as string,
      ),
    ).not.toThrow();
    expect(() =>
      VersionCheck.checkLightningVersion(
        LndClient.serviceName,
        symbol,
        limits.minimal as string,
      ),
    ).not.toThrow();
  });

  test('should check version of CLN clients', () => {
    const symbol = 'BTC';
    const limits = VersionCheck['versionLimits'][ClnClient.serviceName];

    expect(() =>
      VersionCheck.checkLightningVersion(ClnClient.serviceName, symbol, 'v22'),
    ).toThrow(
      `unsupported BTC CLN version: v22; min version ${limits.minimal}; max version ${limits.maximal}`,
    );

    const maxThrowVersion = `v${
      Number((limits.maximal as string).split('.')[0]) + 1
    }.0`;
    expect(() =>
      VersionCheck.checkLightningVersion(
        ClnClient.serviceName,
        symbol,
        maxThrowVersion,
      ),
    ).toThrow(
      `unsupported BTC CLN version: ${maxThrowVersion}; min version ${limits.minimal}; max version ${limits.maximal}`,
    );

    expect(() =>
      VersionCheck.checkLightningVersion(
        ClnClient.serviceName,
        symbol,
        limits.maximal as string,
      ),
    ).not.toThrow();
    expect(() =>
      VersionCheck.checkLightningVersion(
        ClnClient.serviceName,
        symbol,
        limits.minimal as string,
      ),
    ).not.toThrow();
  });

  test('should allow modded versions of CLN', () => {
    expect(() =>
      VersionCheck.checkLightningVersion(
        ClnClient.serviceName,
        'BTC',
        'v26.04-modded',
      ),
    ).not.toThrow();
  });
});
