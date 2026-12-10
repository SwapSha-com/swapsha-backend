import * as Core from '../../../lib/Core';
import Logger from '../../../lib/Logger';
import { TxView } from '../../../lib/TxView';
import { CurrencyType, SwapType } from '../../../lib/consts/Enums';
import ChainSwapRepository from '../../../lib/db/repositories/ChainSwapRepository';
import ServerClaimRepository from '../../../lib/db/repositories/ServerClaimRepository';
import ClaimWatcher, {
  MAX_FEE_SHARE,
  URGENT_BLOCKS,
  WAIT_BLOCKS,
  decideBump,
} from '../../../lib/swap/ClaimWatcher';

// D60: SwapSha's claims of users' lockups are watched until they confirm,
// and their fee is raised before the user's refund opens
describe('ClaimWatcher', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('decideBump', () => {
    test('raises to the estimate when it is at least 1 sat/vB above', () => {
      expect(
        decideBump({
          currentRate: 1.01,
          target: 3,
          blocksWaited: 0,
          blocksLeft: 80,
        }),
      ).toEqual({ rate: 3, reason: 'the fee estimate is now 3 sat/vB' });
    });

    test('does not raise for a small change in the estimate', () => {
      expect(
        decideBump({
          currentRate: 2.5,
          target: 3,
          blocksWaited: 1,
          blocksLeft: 80,
        }),
      ).toBeUndefined();
    });

    test(`raises after ${WAIT_BLOCKS} blocks unconfirmed, even if the estimate did not move`, () => {
      // Dec 8: 1.01 sat/vB, the node still estimating about 1
      expect(
        decideBump({
          currentRate: 1.01,
          target: 1.1,
          blocksWaited: WAIT_BLOCKS,
          blocksLeft: 80,
        }),
      ).toEqual({ rate: 2.1, reason: `unconfirmed for ${WAIT_BLOCKS} blocks` });
      expect(
        decideBump({
          currentRate: 6,
          target: 1.1,
          blocksWaited: WAIT_BLOCKS + 2,
          blocksLeft: 80,
        }),
      ).toEqual({
        rate: 9,
        reason: `unconfirmed for ${WAIT_BLOCKS + 2} blocks`,
      });
    });

    test(`doubles at every block within ${URGENT_BLOCKS} blocks of the timeout`, () => {
      expect(
        decideBump({
          currentRate: 4,
          target: 4,
          blocksWaited: 1,
          blocksLeft: 10,
        }),
      ).toEqual({
        rate: 8,
        reason: "10 blocks before the user's refund opens",
      });
      // just sent: give it a block first
      expect(
        decideBump({
          currentRate: 4,
          target: 4,
          blocksWaited: 0,
          blocksLeft: 10,
        }),
      ).toBeUndefined();
    });

    test('follows the estimate when it is above the urgent raise', () => {
      expect(
        decideBump({
          currentRate: 2,
          target: 9,
          blocksWaited: 1,
          blocksLeft: 5,
        }),
      ).toEqual({ rate: 9, reason: 'the fee estimate is now 9 sat/vB' });
    });
  });

  const chainClient = (overrides: Record<string, unknown> = {}) => ({
    symbol: 'SHA256',
    currencyType: CurrencyType.BitcoinLike,
    getBlockchainInfo: jest.fn().mockResolvedValue({ blocks: 979400 }),
    getWalletTransaction: jest.fn(),
    sendRawTransaction: jest.fn().mockResolvedValue('txid'),
    getRawTransaction: jest.fn().mockResolvedValue('lockuphex'),
    estimateFee: jest.fn().mockResolvedValue(1.1),
    ...overrides,
  });

  const chainSwap = {
    type: SwapType.Chain,
    id: 'WxPd7SQqv7A2',
    preimage: 'aa'.repeat(32),
    receivingData: {
      symbol: 'SHA256',
      transactionId: 'lockup',
      transactionVout: 0,
      timeoutBlockHeight: 979488,
    },
  };

  describe('record', () => {
    test('records a claim with its rate and the tip', async () => {
      const add = jest
        .spyOn(ServerClaimRepository, 'add')
        .mockResolvedValue({} as any);
      jest.spyOn(TxView, 'of').mockReturnValue({
        id: 'claim1',
        hex: 'c1',
        vsize: () => 111,
      } as any);

      await ClaimWatcher.record(
        Logger.disabledLogger,
        chainClient() as any,
        chainSwap as any,
        {} as any,
        112,
      );

      expect(add).toHaveBeenCalledWith({
        swapId: 'WxPd7SQqv7A2',
        swapType: 'chain',
        symbol: 'SHA256',
        transactionId: 'claim1',
        transactionHex: 'c1',
        lockupTransactionId: 'lockup',
        lockupVout: 0,
        timeoutBlockHeight: 979488,
        feeRate: 1.01,
        broadcastHeight: 979400,
      });
    });

    test('records nothing for chains without UTXO claims', async () => {
      const add = jest.spyOn(ServerClaimRepository, 'add');
      await ClaimWatcher.record(
        Logger.disabledLogger,
        chainClient({ currencyType: CurrencyType.Liquid }) as any,
        chainSwap as any,
        {} as any,
        112,
      );
      expect(add).not.toHaveBeenCalled();
    });

    test('never throws, so the claim itself is not undone', async () => {
      jest
        .spyOn(ServerClaimRepository, 'add')
        .mockRejectedValue(new Error('database down'));
      jest.spyOn(TxView, 'of').mockReturnValue({
        id: 'claim1',
        hex: 'c1',
        vsize: () => 111,
      } as any);

      await expect(
        ClaimWatcher.record(
          Logger.disabledLogger,
          chainClient() as any,
          chainSwap as any,
          {} as any,
          112,
        ),
      ).resolves.toBeUndefined();
    });
  });

  const pendingClaim = (overrides: Record<string, unknown> = {}) => ({
    swapId: 'WxPd7SQqv7A2',
    swapType: 'chain',
    symbol: 'SHA256',
    transactionId: 'claim1',
    transactionHex: 'c1',
    lockupTransactionId: 'lockup',
    lockupVout: 0,
    timeoutBlockHeight: 979488,
    feeRate: 1.01,
    broadcastHeight: 979400,
    bumps: 0,
    status: 'pending',
    confirmedHeight: null,
    ...overrides,
  });

  const watcher = (client: ReturnType<typeof chainClient>) => {
    const sidecar = { on: jest.fn() };
    const wallet = {
      type: CurrencyType.BitcoinLike,
      getAddress: jest.fn().mockResolvedValue('bc1qnew'),
    };
    const w = new ClaimWatcher(
      Logger.disabledLogger,
      sidecar as any,
      { wallets: new Map([['SHA256', wallet]]) } as any,
      {} as any,
    );
    w.init(
      new Map([
        [
          'SHA256',
          {
            symbol: 'SHA256',
            type: CurrencyType.BitcoinLike,
            chainClient: client,
          } as any,
        ],
      ]),
    );
    return { w, sidecar, wallet };
  };

  describe('check', () => {
    test('marks a claim confirmed', async () => {
      const claim = pendingClaim();
      jest
        .spyOn(ServerClaimRepository, 'getPending')
        .mockResolvedValue([claim as any]);
      const confirmed = jest
        .spyOn(ServerClaimRepository, 'setConfirmed')
        .mockResolvedValue({} as any);
      const client = chainClient({
        getWalletTransaction: jest
          .fn()
          .mockResolvedValue({ confirmations: 2, blockheight: 979401 }),
      });
      const { w } = watcher(client);

      await w.check('SHA256', 979402);
      expect(confirmed).toHaveBeenCalledWith(claim, 979401);
      expect(client.sendRawTransaction).not.toHaveBeenCalled();
    });

    test('marks a claim replaced when another spend of the lockup is in a block', async () => {
      const claim = pendingClaim();
      jest
        .spyOn(ServerClaimRepository, 'getPending')
        .mockResolvedValue([claim as any]);
      const replaced = jest
        .spyOn(ServerClaimRepository, 'setReplaced')
        .mockResolvedValue({} as any);
      const { w } = watcher(
        chainClient({
          getWalletTransaction: jest
            .fn()
            .mockResolvedValue({ confirmations: -1 }),
        }),
      );

      await w.check('SHA256', 979402);
      expect(replaced).toHaveBeenCalledWith(claim);
    });

    test('sends an unconfirmed claim again and waits while no raise is due', async () => {
      const claim = pendingClaim();
      jest
        .spyOn(ServerClaimRepository, 'getPending')
        .mockResolvedValue([claim as any]);
      const client = chainClient({
        getWalletTransaction: jest.fn().mockResolvedValue({ confirmations: 0 }),
      });
      const { w } = watcher(client);
      const raiseFee = jest.fn();
      (w as any).raiseFee = raiseFee;

      await w.check('SHA256', 979401);
      expect(client.sendRawTransaction).toHaveBeenCalledWith('c1');
      expect(raiseFee).not.toHaveBeenCalled();
    });

    test(`raises the fee after ${WAIT_BLOCKS} blocks unconfirmed`, async () => {
      const claim = pendingClaim();
      jest
        .spyOn(ServerClaimRepository, 'getPending')
        .mockResolvedValue([claim as any]);
      const client = chainClient({
        getWalletTransaction: jest.fn().mockResolvedValue({ confirmations: 0 }),
      });
      const { w } = watcher(client);
      const raiseFee = jest.fn();
      (w as any).raiseFee = raiseFee;

      await w.check('SHA256', 979400 + WAIT_BLOCKS);
      expect(raiseFee).toHaveBeenCalledWith(
        expect.anything(),
        claim,
        { rate: 2.1, reason: `unconfirmed for ${WAIT_BLOCKS} blocks` },
        979400 + WAIT_BLOCKS,
      );
    });

    test('keeps going when the pending claims cannot be read', async () => {
      jest
        .spyOn(ServerClaimRepository, 'getPending')
        .mockRejectedValue(new Error('database down'));
      const { w } = watcher(chainClient());
      await expect(w.check('SHA256', 979401)).resolves.toBeUndefined();
    });
  });

  describe('raiseFee', () => {
    const amount = 51_000n;

    const setUp = (send: jest.Mock) => {
      const claim = pendingClaim();
      const client = chainClient({ sendRawTransaction: send });
      const { w, wallet } = watcher(client);
      jest
        .spyOn(ChainSwapRepository, 'getChainSwap')
        .mockResolvedValue(chainSwap as any);
      jest.spyOn(Core, 'parseTransaction').mockReturnValue({} as any);
      const details = jest
        .spyOn(Core, 'constructClaimDetails')
        .mockReturnValue({ amount } as any);
      // A script-path claim of 150 vB at the rate asked for
      const vsize = 150;
      jest
        .spyOn(Core, 'constructClaimTransaction')
        .mockImplementation((_w, _d, _a, rate: number) => {
          const fee = BigInt(Math.ceil(rate * vsize));
          return {
            outputsLength: 1,
            getOutput: () => ({ amount: amount - fee }),
            rate,
          } as any;
        });
      jest.spyOn(TxView, 'of').mockImplementation(
        (tx: any) =>
          ({
            id: `claim@${tx.rate}`,
            hex: `hex@${tx.rate}`,
            vsize: () => vsize,
          }) as any,
      );
      const order: string[] = [];
      const setReplacement = jest
        .spyOn(ServerClaimRepository, 'setReplacement')
        .mockImplementation(async () => {
          order.push('recorded');
          return {} as any;
        });
      send.mockImplementation(async () => {
        order.push('sent');
        return 'txid';
      });
      const restore = jest
        .spyOn(ServerClaimRepository, 'restore')
        .mockResolvedValue({} as any);
      return {
        w,
        claim,
        client,
        wallet,
        details,
        setReplacement,
        restore,
        order,
      };
    };

    test('replaces the claim with a script-path claim at the new rate, recorded before it is sent', async () => {
      const { w, claim, client, details, setReplacement, order } = setUp(
        jest.fn(),
      );

      await (w as any).raiseFee(
        { symbol: 'SHA256', chainClient: client },
        claim,
        { rate: 2.1, reason: 'unconfirmed for 3 blocks' },
        979403,
      );

      // with the preimage, so it spends the claim leaf
      expect(details.mock.calls[0][4]).toEqual(
        Buffer.from('aa'.repeat(32), 'hex'),
      );
      expect(client.getRawTransaction).toHaveBeenCalledWith('lockup', {
        vout: 0,
      });
      expect(setReplacement).toHaveBeenCalledWith(claim, {
        transactionId: 'claim@2.1',
        transactionHex: 'hex@2.1',
        feeRate: 2.1,
        broadcastHeight: 979403,
      });
      expect(client.sendRawTransaction).toHaveBeenCalledWith('hex@2.1');
      expect(order).toEqual(['recorded', 'sent']);
    });

    test('goes back to the previous version when the replacement is refused', async () => {
      const send = jest.fn();
      const { w, claim, client, restore } = setUp(send);
      send.mockImplementation(async () => {
        throw new Error('insufficient fee');
      });

      await (w as any).raiseFee(
        { symbol: 'SHA256', chainClient: client },
        claim,
        { rate: 2.1, reason: 'unconfirmed for 3 blocks' },
        979403,
      );
      expect(restore).toHaveBeenCalledWith(claim, {
        transactionId: 'claim1',
        transactionHex: 'c1',
        feeRate: 1.01,
        broadcastHeight: 979400,
        bumps: 0,
      });
    });

    test(`never pays more than ${MAX_FEE_SHARE * 100} % of the lockup`, async () => {
      const { w, claim, client, setReplacement } = setUp(jest.fn());

      await (w as any).raiseFee(
        { symbol: 'SHA256', chainClient: client },
        claim,
        { rate: 400, reason: "2 blocks before the user's refund opens" },
        979486,
      );
      // 25,500 sats over 150 vB
      expect(setReplacement).toHaveBeenCalledWith(
        claim,
        expect.objectContaining({ feeRate: 170 }),
      );
    });
  });
});
