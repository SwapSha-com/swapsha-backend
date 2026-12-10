import { DataTypes, Model, type Sequelize } from 'sequelize';

/**
 * D60: a claim SwapSha broadcast of a user's lockup, watched until it
 * confirms. Until then the user's refund path opens at timeoutBlockHeight,
 * and a refund could replace the claim.
 */
enum ServerClaimStatus {
  Pending = 'pending',
  Confirmed = 'confirmed',
  // Another spend of the user's lockup confirmed instead of SwapSha's claim
  Replaced = 'replaced',
}

type ServerClaimType = {
  swapId: string;
  swapType: string;
  symbol: string;
  // The claim's current version; a fee raise replaces it
  transactionId: string;
  transactionHex: string;
  lockupTransactionId: string;
  lockupVout: number;
  timeoutBlockHeight: number;
  // sat/vB of the current version
  feeRate: number;
  // The tip when the current version was broadcast
  broadcastHeight: number | null;
  bumps: number;
  status: ServerClaimStatus;
  confirmedHeight: number | null;
};

class ServerClaim extends Model implements ServerClaimType {
  declare swapId: string;
  declare swapType: string;
  declare symbol: string;
  declare transactionId: string;
  declare transactionHex: string;
  declare lockupTransactionId: string;
  declare lockupVout: number;
  declare timeoutBlockHeight: number;
  declare feeRate: number;
  declare broadcastHeight: number | null;
  declare bumps: number;
  declare status: ServerClaimStatus;
  declare confirmedHeight: number | null;

  declare createdAt: Date;
  declare updatedAt: Date;

  public static load = (sequelize: Sequelize): void => {
    ServerClaim.init(
      {
        swapId: {
          type: new DataTypes.STRING(255),
          primaryKey: true,
          allowNull: false,
        },
        swapType: {
          type: new DataTypes.STRING(255),
          allowNull: false,
        },
        symbol: {
          type: new DataTypes.STRING(255),
          allowNull: false,
        },
        transactionId: {
          type: new DataTypes.STRING(255),
          allowNull: false,
        },
        transactionHex: {
          type: new DataTypes.TEXT(),
          allowNull: false,
        },
        lockupTransactionId: {
          type: new DataTypes.STRING(255),
          allowNull: false,
        },
        lockupVout: {
          type: new DataTypes.INTEGER(),
          allowNull: false,
        },
        timeoutBlockHeight: {
          type: new DataTypes.INTEGER(),
          allowNull: false,
        },
        feeRate: {
          type: new DataTypes.DOUBLE(),
          allowNull: false,
        },
        broadcastHeight: {
          type: new DataTypes.INTEGER(),
          allowNull: true,
        },
        bumps: {
          type: new DataTypes.INTEGER(),
          allowNull: false,
          defaultValue: 0,
        },
        status: {
          type: new DataTypes.STRING(255),
          allowNull: false,
        },
        confirmedHeight: {
          type: new DataTypes.INTEGER(),
          allowNull: true,
        },
      },
      {
        sequelize,
        timestamps: true,
        underscored: true,
        tableName: 'server_claims',
        indexes: [
          {
            unique: false,
            fields: ['status'],
          },
        ],
      },
    );
  };
}

export default ServerClaim;
export { ServerClaimStatus, ServerClaimType };
