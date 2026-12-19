import { BlockHeader, Networks } from 'boltz-core';
import { formatError } from '../Utils';
import type ChainClient from '../chain/ChainClient';
import { resolveBitcoinNetwork } from '../consts/BitcoinNetworks';

type NetworkKind = 'mainnet' | 'testnet' | 'regtest';

/**
 * Currency configs name networks the boltz-core way ("bitcoinMainnet",
 * "bitcoinTestnet", "bitcoinRegtest"), the short way ("mainnet") or the v4 way
 * ("bitcoin"). All of them must land on the same answer, or the mainnet guard
 * below can be skipped by spelling. Unknown names fail closed.
 */
export const networkKind = (name: string): NetworkKind => {
  const lower = name.toLowerCase();
  if (lower === 'mainnet') return 'mainnet';
  if (lower === 'testnet' || lower === 'testnet4') return 'testnet';
  if (lower === 'regtest') return 'regtest';
  const resolved = resolveBitcoinNetwork(name);
  if (resolved === Networks.bitcoin) return 'mainnet';
  if (resolved === Networks.testnet) return 'testnet';
  if (resolved === Networks.regtest) return 'regtest';
  throw new ChainIdentityError(`unknown network "${name}"`);
};

/** What getblockchaininfo.chain may say for each configured network. */
const NODE_CHAINS: Record<NetworkKind, string[]> = {
  mainnet: ['main'],
  testnet: ['testnet4', 'test', 'signet'],
  regtest: ['regtest'],
};

type Deployment = { height?: number; active?: boolean };

type DeploymentInfo = {
  // Knots 29.4.1+ reports the PoW change next to `deployments`, not inside it
  blake2b?: Deployment;
  deployments?: Record<string, Deployment>;
};

export class ChainIdentityError extends Error {}

/**
 * Refuse to run when a currency's node is on the other chain.
 *
 * A BLAKE2b currency (`blake2b = true`) must be connected to a node that has
 * activated the BLAKE2b deployment, whose fork block carries a v2 header, and
 * (on mainnet) whose fork block is the known one. Any other Bitcoin currency
 * must be connected to a node where that deployment is not active. Pointing
 * the SHA-256 currency at a BLAKE2b node, or the BLAKE2b currency at a
 * SHA-256 node, stops startup.
 *
 * Mainnet runs the same checks against the real nodes. Swaps on mainnet are
 * turned down separately until Phase 5 (MainnetLock, Blueprint D7, D37).
 */
export const verifyChainIdentity = async (
  client: ChainClient,
  expectBlake2b: boolean,
  network: string,
): Promise<string> => {
  const symbol = client.symbol;
  let info: DeploymentInfo;
  try {
    info = await client.rpc<DeploymentInfo>('getdeploymentinfo');
  } catch (error) {
    if (expectBlake2b) {
      throw new ChainIdentityError(
        `${symbol}: getdeploymentinfo failed: ${formatError(error)}`,
      );
    }
    // Nodes too old for getdeploymentinfo cannot be on the BLAKE2b chain.
    // Review finding L9 (Dec 18): only "no such method" means that. Any
    // other failure (a timeout, a node still starting) says nothing about
    // which chain the node is on, and must not pass it as SHA-256.
    if (!/method not found|-32601/i.test(formatError(error))) {
      throw new ChainIdentityError(
        `${symbol}: getdeploymentinfo failed, so the node's chain is not known: ${formatError(error)}`,
      );
    }
    info = {};
  }
  const deployment = info.blake2b ?? info.deployments?.blake2b;
  const active = deployment?.active === true;
  const kind = networkKind(network);
  const isMainnet = kind === 'mainnet';

  // The node must be on the network the config says, not just the right PoW
  const { chain } = await client.rpc<{ chain: string }>('getblockchaininfo');
  if (!NODE_CHAINS[kind].includes(chain)) {
    throw new ChainIdentityError(
      `${symbol} is configured for ${network} but its node is on "${chain}"`,
    );
  }

  if (!expectBlake2b) {
    if (active) {
      throw new ChainIdentityError(
        `${symbol} is configured as a SHA-256 currency but its node follows the BLAKE2b chain (deployment active at ${deployment?.height}). Set blake2b = true or point it at a SHA-256 node.`,
      );
    }
    return `${symbol}: SHA-256 chain (no active BLAKE2b deployment)`;
  }

  if (!active || deployment?.height === undefined) {
    throw new ChainIdentityError(
      `${symbol} is configured with blake2b = true but its node has no active BLAKE2b deployment. Is it a Knots 29.4.1+ node on the BLAKE2b chain? getdeploymentinfo returned: ${JSON.stringify(info)}`,
    );
  }

  const forkHash = await client.getBlockhash(deployment.height);
  const rawHeader = await client.rpc<string>('getblockheader', [
    forkHash,
    false,
  ]);
  const header = BlockHeader.parseBlockHeader(rawHeader);
  if (!header.isV2 || BlockHeader.blockHashHex(header) !== forkHash) {
    throw new ChainIdentityError(
      `${symbol} fork block ${deployment.height} is not a valid v2 BLAKE2b header`,
    );
  }

  // BLAKE2b exists on testnet4 only, at a fixed height
  if (
    kind === 'testnet' &&
    (chain !== 'testnet4' ||
      deployment.height !== BlockHeader.TESTNET4_FORK_HEIGHT)
  ) {
    throw new ChainIdentityError(
      `${symbol} BLAKE2b fork on "${chain}" at ${deployment.height}; expected testnet4 at ${BlockHeader.TESTNET4_FORK_HEIGHT}`,
    );
  }

  if (isMainnet) {
    if (
      deployment.height !== BlockHeader.MAINNET_FORK.height ||
      forkHash !== BlockHeader.MAINNET_FORK.hash
    ) {
      throw new ChainIdentityError(
        `${symbol} fork block ${deployment.height} ${forkHash} is not the BLAKE2b mainnet fork block`,
      );
    }
  }

  return `${symbol}: BLAKE2b chain, fork block ${deployment.height} ${forkHash}`;
};

/** Height of the BLAKE2b fork as the node reports it, if it has one. */
export const blake2bForkHeight = async (
  client: ChainClient,
): Promise<number | undefined> => {
  const info = await client.rpc<DeploymentInfo>('getdeploymentinfo');
  const deployment = info.blake2b ?? info.deployments?.blake2b;
  return deployment?.active === true ? deployment.height : undefined;
};
