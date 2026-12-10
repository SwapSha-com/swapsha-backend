import ServerClaim, {
  ServerClaimStatus,
  type ServerClaimType,
} from '../models/ServerClaim';

class ServerClaimRepository {
  public static add = async (
    claim: Omit<ServerClaimType, 'status' | 'bumps' | 'confirmedHeight'>,
  ) => {
    const [row] = await ServerClaim.upsert(
      {
        ...claim,
        bumps: 0,
        status: ServerClaimStatus.Pending,
        confirmedHeight: null,
      },
      { returning: true },
    );
    return row;
  };

  public static get = (swapId: string) => ServerClaim.findByPk(swapId);

  public static getPending = (symbol: string) =>
    ServerClaim.findAll({
      where: { symbol, status: ServerClaimStatus.Pending },
      order: [['timeoutBlockHeight', 'ASC']],
    });

  public static setReplacement = async (
    claim: ServerClaim,
    replacement: {
      transactionId: string;
      transactionHex: string;
      feeRate: number;
      broadcastHeight: number;
    },
  ) =>
    claim.update({
      ...replacement,
      bumps: claim.bumps + 1,
    });

  /** Back to an earlier version when the replacement was not accepted */
  public static restore = async (
    claim: ServerClaim,
    previous: Pick<
      ServerClaimType,
      | 'transactionId'
      | 'transactionHex'
      | 'feeRate'
      | 'broadcastHeight'
      | 'bumps'
    >,
  ) => claim.update(previous);

  public static setBroadcastHeight = (claim: ServerClaim, height: number) =>
    claim.update({ broadcastHeight: height });

  public static setConfirmed = (claim: ServerClaim, height: number | null) =>
    claim.update({
      status: ServerClaimStatus.Confirmed,
      confirmedHeight: height,
    });

  public static setReplaced = (claim: ServerClaim) =>
    claim.update({ status: ServerClaimStatus.Replaced });
}

export default ServerClaimRepository;
