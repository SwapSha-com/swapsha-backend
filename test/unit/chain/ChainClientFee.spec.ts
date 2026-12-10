import Logger from '../../../lib/Logger';
import ChainClient from '../../../lib/chain/ChainClient';
import { CurrencyType } from '../../../lib/consts/Enums';
import type Sidecar from '../../../lib/sidecar/Sidecar';

// D60: every fee SwapSha picks starts from the node's estimate, raised to what
// the last blocks took when the blocks show more
describe('ChainClient fee estimate', () => {
  const create = (estimate: number, percentiles: number[] | Error) => {
    const sidecar = {
      on: jest.fn(),
      estimateFee: jest.fn().mockResolvedValue(estimate),
    } as unknown as Sidecar;
    const client = new ChainClient(
      Logger.disabledLogger,
      sidecar,
      'mainnet',
      { host: '127.0.0.1', port: 8332, user: 'u', password: 'p' },
      'SHA256',
    );
    const request = jest.fn(async (method: string) => {
      switch (method) {
        case 'getbestblockhash':
          return 'tip';
        case 'getblockheader':
          return { height: 979500 };
        case 'getblockstats':
          if (percentiles instanceof Error) throw percentiles;
          return { feerate_percentiles: percentiles };
      }
      throw new Error(`unexpected ${method}`);
    });
    (client as any).client = { request };
    return { client, request, sidecar };
  };

  test('uses what the last blocks took when the node estimates less', async () => {
    // Dec 9: the node said 1.1 sat/vB while blocks took 3 and up
    const { client } = create(1.1, [2, 3, 5, 9, 40]);
    await expect(client.estimateFee()).resolves.toEqual(3);
  });

  test("keeps the node's estimate when it is higher", async () => {
    const { client } = create(12.4, [2, 3, 5, 9, 40]);
    await expect(client.estimateFee()).resolves.toEqual(12.4);
  });

  test("keeps the node's estimate when the blocks cannot be read", async () => {
    const { client, request } = create(1.1, new Error('Method not found'));
    request.mockImplementation(async (method: string) => {
      if (method === 'getbestblockhash') throw new Error('connection refused');
      throw new Error(method);
    });
    await expect(client.estimateFee()).resolves.toEqual(1.1);
  });

  test('leaves Liquid as it was', async () => {
    const { client, request } = create(0.1, [2, 3, 5, 9, 40]);
    client.currencyType = CurrencyType.Liquid;
    await expect(client.estimateFee()).resolves.toEqual(0.1);
    expect(request).not.toHaveBeenCalled();
  });
});
