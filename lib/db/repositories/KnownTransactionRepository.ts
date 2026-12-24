import ChainSwapData from '../models/ChainSwapData';
import ReverseSwap from '../models/ReverseSwap';
import Swap from '../models/Swap';
import TransactionLabel from '../models/TransactionLabel';

/**
 * The second reviewer's finding B: the ids of the transactions of a currency that the
 * database knows of, to tell a wallet send it lost from one it made.
 */
class KnownTransactionRepository {
  public static getIds = async (symbol: string): Promise<Set<string>> => {
    const [labels, chainSwaps, reverseSwaps, swaps] = await Promise.all([
      TransactionLabel.findAll({ where: { symbol }, attributes: ['id'] }),
      ChainSwapData.findAll({
        where: { symbol },
        attributes: ['transactionId'],
      }),
      // A reverse swap's lockup, whichever chain it is on
      ReverseSwap.findAll({ attributes: ['transactionId'] }),
      Swap.findAll({ attributes: ['lockupTransactionId'] }),
    ]);

    const ids = new Set<string>();
    for (const label of labels) ids.add(label.id);
    for (const data of chainSwaps) {
      if (data.transactionId) ids.add(data.transactionId);
    }
    for (const reverse of reverseSwaps) {
      if (reverse.transactionId) ids.add(reverse.transactionId);
    }
    for (const swap of swaps) {
      if (swap.lockupTransactionId) ids.add(swap.lockupTransactionId);
    }
    return ids;
  };
}

export default KnownTransactionRepository;
