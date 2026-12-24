import { QueryTypes } from 'sequelize';
import type { KeyProviderType } from '../models/KeyProvider';
import KeyProvider from '../models/KeyProvider';

class KeyRepository {
  public static getKeyProviders = (): Promise<KeyProviderType[]> => {
    return KeyProvider.findAll();
  };

  public static getKeyProvider = (
    symbol: string,
  ): Promise<KeyProviderType | null> => {
    return KeyProvider.findOne({
      where: {
        symbol,
      },
    });
  };

  public static addKeyProvider = (
    wallet: KeyProviderType,
  ): Promise<KeyProviderType> => {
    return KeyProvider.create(wallet);
  };

  public static incrementHighestUsedIndex = async (
    symbol: string,
  ): Promise<number | undefined> => {
    const results = await KeyProvider.sequelize!.query<{
      highestUsedIndex: number;
    }>(
      'UPDATE keys SET "highestUsedIndex" = "highestUsedIndex" + 1 WHERE symbol = $1 RETURNING "highestUsedIndex"',
      {
        bind: [symbol],
        type: QueryTypes.SELECT, // has to be select for returning the new index
      },
    );

    if (!results || results.length === 0) {
      return undefined;
    }

    return results[0].highestUsedIndex;
  };

  /**
   * The second reviewer's finding B: moves every key provider's highestUsedIndex forward by
   * `margin`, in one statement. Returns each symbol's index before and after.
   */
  public static advanceHighestUsedIndex = async (
    margin: number,
  ): Promise<{ symbol: string; from: number; to: number }[]> => {
    if (!Number.isInteger(margin) || margin < 1) {
      throw new Error(
        `key index margin must be a whole number (got ${margin})`,
      );
    }

    const results = await KeyProvider.sequelize!.query<{
      symbol: string;
      highestUsedIndex: number;
    }>(
      'UPDATE keys SET "highestUsedIndex" = "highestUsedIndex" + $1 RETURNING symbol, "highestUsedIndex"',
      {
        bind: [margin],
        type: QueryTypes.SELECT,
      },
    );

    return (results ?? []).map((row) => ({
      symbol: row.symbol,
      from: row.highestUsedIndex - margin,
      to: row.highestUsedIndex,
    }));
  };
}

export default KeyRepository;
