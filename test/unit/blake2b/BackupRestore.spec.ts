import fs from 'fs';
import os from 'os';
import path from 'path';
import Logger from '../../../lib/Logger';
import {
  DEFAULT_KEY_INDEX_MARGIN,
  advanceKeyIndexes,
  findLostLockups,
  listUnknownSends,
  restoreFileName,
  swapIdFromLabel,
} from '../../../lib/blake2b/BackupRestore';
import KeyProvider from '../../../lib/db/models/KeyProvider';
import KeyRepository from '../../../lib/db/repositories/KeyRepository';

// The second reviewer's finding B, backend side
const send = (txid: string, overrides: Record<string, unknown> = {}) => ({
  txid,
  category: 'send',
  vout: 0,
  address: 'bc1qaddress',
  amount: -0.001,
  confirmations: 3,
  time: 1_800_000_000,
  label: '',
  ...overrides,
});

const nodeWith = (transactions: unknown[]): any => ({
  walletRpc: jest.fn(async (method: string, params?: unknown[]) => {
    expect(method).toBe('listtransactions');
    const [, count, skip] = params as [string, number, number];
    return transactions.slice(skip, skip + count);
  }),
});

describe('listUnknownSends', () => {
  test('lists the sends the database does not know, oldest first', async () => {
    const node = nodeWith([
      send('known'),
      send('lost1', { label: 'Lockup for Chain Swap abc123', amount: -0.5 }),
      send('lost2', { vout: 1 }),
    ]);

    const lost = await listUnknownSends(node, new Set(['known']));

    expect(lost.map((l) => l.txid)).toEqual(['lost1', 'lost2']);
    expect(lost[0]).toMatchObject({
      amount: 50_000_000,
      swapId: 'abc123',
      label: 'Lockup for Chain Swap abc123',
      confirmations: 3,
    });
    expect(lost[1].vout).toBe(1);
  });

  test('skips receives, change, generates and abandoned sends', async () => {
    const node = nodeWith([
      send('r', { category: 'receive', amount: 1 }),
      send('g', { category: 'generate', amount: 1 }),
      send('a', { abandoned: true }),
      send('s'),
    ]);
    expect(
      (await listUnknownSends(node, new Set())).map((l) => l.txid),
    ).toEqual(['s']);
  });

  test('reads every page', async () => {
    const many = Array.from({ length: 1_201 }, (_, i) => send(`tx${i}`));
    const node = nodeWith(many);
    const lost = await listUnknownSends(node, new Set(['tx0']));
    expect(lost).toHaveLength(1_200);
    expect(node.walletRpc).toHaveBeenCalledTimes(3);
  });

  test('an unreadable wallet is an error, not an empty list', async () => {
    const node = {
      walletRpc: jest.fn().mockRejectedValue(new Error('wallet not loaded')),
    };
    await expect(listUnknownSends(node, new Set())).rejects.toThrow(
      'wallet not loaded',
    );
  });

  test('swap ids come from labels that name one', () => {
    expect(swapIdFromLabel('Lockup for Chain Swap kamSb3HUCzy4')).toBe(
      'kamSb3HUCzy4',
    );
    expect(swapIdFromLabel('Batch claim of Swaps a1, b2')).toBe('a1');
    expect(swapIdFromLabel('withdrawal')).toBeUndefined();
  });
});

describe('listtransactions as the node answers (regtest, Dec 21)', () => {
  // Shape of a real entry for a lockup: the text of the send is `comment`,
  // `label` is empty
  const real = {
    address: 'bcrt1pnvm4kgunujha6xey625aa0jp20yd50w492asvcwv58427wlgraqs6au7an',
    category: 'send',
    amount: -0.00099195,
    label: '',
    vout: 0,
    fee: -0.00000141,
    confirmations: 1,
    blockhash: '00'.repeat(32),
    blockheight: 210,
    blockindex: 1,
    blocktime: 1797817591,
    txid: '369bc29bf392e8db5b981b30fdce514be9f494cecdb192ba186e1287258688bd',
    wtxid: 'ab'.repeat(32),
    walletconflicts: [],
    time: 1797817591,
    timereceived: 1797817591,
    comment: 'Lockup for Chain Swap kVkbPG8s4rZU',
    'bip125-replaceable': 'no',
    abandoned: false,
  };

  test('the swap id is read from comment', async () => {
    const [lost] = await listUnknownSends(nodeWith([real]), new Set());
    expect(lost.swapId).toBe('kVkbPG8s4rZU');
    expect(lost.label).toBe('Lockup for Chain Swap kVkbPG8s4rZU');
    expect(lost.amount).toBe(99_195);
  });

  test('label is the fallback when there is no comment', async () => {
    const [lost] = await listUnknownSends(
      nodeWith([
        { ...real, comment: undefined, label: 'Lockup for Chain Swap q1' },
      ]),
      new Set(),
    );
    expect(lost.swapId).toBe('q1');
  });

  test('a send with neither has no swap id', async () => {
    const [lost] = await listUnknownSends(
      nodeWith([{ ...real, comment: '', label: '' }]),
      new Set(),
    );
    expect(lost.swapId).toBeUndefined();
  });
});

describe('restore steps', () => {
  let dir: string;
  const logger = Logger.disabledLogger;
  const stateFile = () => path.join(dir, restoreFileName);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swapsha-restore-'));
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('without a request nothing is done', async () => {
    const advance = jest.fn();
    expect(
      await advanceKeyIndexes(logger, dir, undefined, undefined, advance),
    ).toBe(false);
    expect(await advanceKeyIndexes(logger, dir, '', undefined, advance)).toBe(
      false,
    );
    expect(advance).not.toHaveBeenCalled();
    expect(fs.existsSync(stateFile())).toBe(false);
  });

  test('moves the key indexes by 10000 by default, once per request', async () => {
    const advance = jest
      .fn()
      .mockResolvedValue([{ symbol: 'BTC', from: 40, to: 10_040 }]);

    expect(await advanceKeyIndexes(logger, dir, 'r1', undefined, advance)).toBe(
      true,
    );
    expect(advance).toHaveBeenCalledWith(DEFAULT_KEY_INDEX_MARGIN);
    expect(JSON.parse(fs.readFileSync(stateFile(), 'utf-8'))).toMatchObject({
      request: 'r1',
      advanced: [{ symbol: 'BTC', from: 40, to: 10_040 }],
    });

    // the same request on the next start: no second move
    expect(await advanceKeyIndexes(logger, dir, 'r1', undefined, advance)).toBe(
      false,
    );
    expect(advance).toHaveBeenCalledTimes(1);

    // a new restore is a new request, and the margin is configurable
    expect(await advanceKeyIndexes(logger, dir, 'r2', 500, advance)).toBe(true);
    expect(advance).toHaveBeenLastCalledWith(500);
  });

  test('refuses a margin that is not a whole number', async () => {
    const advance = jest.fn();
    await expect(
      advanceKeyIndexes(logger, dir, 'r1', 0.5, advance),
    ).rejects.toThrow(/restoreKeyIndexMargin/);
    expect(advance).not.toHaveBeenCalled();
  });

  test('a failed move leaves the request open', async () => {
    const advance = jest.fn().mockRejectedValue(new Error('database locked'));
    await expect(
      advanceKeyIndexes(logger, dir, 'r1', undefined, advance),
    ).rejects.toThrow('database locked');
    expect(fs.existsSync(stateFile())).toBe(false);
  });

  test('lists lost lockups once the keys were moved, and records them', async () => {
    await advanceKeyIndexes(logger, dir, 'r1', undefined, async () => [
      { symbol: 'BTC', from: 1, to: 10_001 },
    ]);
    const nodes = new Map([
      [
        'BTC',
        nodeWith([
          send('known'),
          send('lost', { label: 'Lockup for Chain Swap zz9' }),
        ]),
      ],
      ['SHA256', nodeWith([send('known2')])],
    ]);
    const knownIds = async (symbol: string) =>
      new Set([symbol === 'BTC' ? 'known' : 'known2']);

    const done = await findLostLockups(logger, dir, 'r1', nodes, knownIds);

    expect(done?.unknownSends?.BTC.map((l) => l.txid)).toEqual(['lost']);
    expect(done?.unknownSends?.SHA256).toEqual([]);
    const saved = JSON.parse(fs.readFileSync(stateFile(), 'utf-8'));
    expect(saved.finished).toEqual(expect.any(String));
    expect(saved.advanced).toHaveLength(1);
    expect(saved.unknownSends.BTC[0].swapId).toBe('zz9');

    // done for this request: not again
    expect(await findLostLockups(logger, dir, 'r1', nodes, knownIds)).toBe(
      undefined,
    );
  });

  test('a wallet that cannot be listed stops startup and keeps the request open', async () => {
    await advanceKeyIndexes(logger, dir, 'r1', undefined, async () => []);
    const nodes = new Map([
      ['BTC', { walletRpc: jest.fn().mockRejectedValue(new Error('down')) }],
    ]);

    await expect(
      findLostLockups(logger, dir, 'r1', nodes as any, async () => new Set()),
    ).rejects.toThrow(/could not list the BTC wallet's sends: down/);
    expect(JSON.parse(fs.readFileSync(stateFile(), 'utf-8')).finished).toBe(
      undefined,
    );
  });

  test('does nothing for a request whose keys were not moved by this process', async () => {
    const nodes = new Map([['BTC', nodeWith([send('x')])]]);
    expect(
      await findLostLockups(logger, dir, 'r1', nodes, async () => new Set()),
    ).toBeUndefined();
  });
});

describe('KeyRepository.advanceHighestUsedIndex', () => {
  afterEach(() => {
    delete (KeyProvider as any).sequelize;
  });

  test('adds the margin to every key provider in one statement', async () => {
    const query = jest.fn().mockResolvedValue([
      { symbol: 'BTC', highestUsedIndex: 10_007 },
      { symbol: 'SHA256', highestUsedIndex: 10_000 },
    ]);
    Object.defineProperty(KeyProvider, 'sequelize', {
      value: { query },
      configurable: true,
      writable: true,
    });

    await expect(
      KeyRepository.advanceHighestUsedIndex(10_000),
    ).resolves.toEqual([
      { symbol: 'BTC', from: 7, to: 10_007 },
      { symbol: 'SHA256', from: 0, to: 10_000 },
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatch(
      /UPDATE keys SET "highestUsedIndex" = "highestUsedIndex" \+ \$1/,
    );
    expect(query.mock.calls[0][1].bind).toEqual([10_000]);
  });

  test('refuses a margin that is not a whole number of at least 1', async () => {
    await expect(KeyRepository.advanceHighestUsedIndex(0)).rejects.toThrow();
    await expect(KeyRepository.advanceHighestUsedIndex(1.5)).rejects.toThrow();
  });
});
