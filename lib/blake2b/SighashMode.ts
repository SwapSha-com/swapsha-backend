import type { SighashMode } from 'boltz-core';

/**
 * Which signature hash each UTXO currency signs with.
 *
 * 'unified' (Knots SIGHASH_UNIFIED, 0x21) for the BLAKE2b chain, so every
 * transaction SwapSha signs there is invalid on the SHA-256 chain and cannot
 * be replayed (Blueprint D6). 'legacy' for everything else.
 *
 * Filled from the currency config (`blake2b = true`) before any client
 * connects, and enforced at connect time by ChainIdentity.
 */
const modes = new Map<string, SighashMode>();

export const setSighashMode = (symbol: string, mode: SighashMode): void => {
  modes.set(symbol, mode);
};

/** Test hook: forget every configured mode */
export const resetSighashModes = (): void => {
  modes.clear();
};

export const sighashModeFor = (symbol: string): SighashMode =>
  modes.get(symbol) ?? 'legacy';

/**
 * The mode to sign with. Review finding L9 (Dec 18): the lookup above gives
 * 'legacy' for a symbol it does not know, and a legacy signature on the
 * BLAKE2b chain is one that can be replayed. Once SwapSha's currencies are
 * configured, signing for a symbol that is not among them is refused.
 * (With nothing configured, as in upstream's own tests, legacy stands.)
 */
export const signingModeFor = (symbol: string): SighashMode => {
  const mode = modes.get(symbol);
  if (mode === undefined && modes.size > 0) {
    throw new Error(
      `${symbol}: no signature hash mode is configured for this currency; not signing`,
    );
  }
  return mode ?? 'legacy';
};

export const isBlake2bCurrency = (symbol: string): boolean =>
  sighashModeFor(symbol) === 'unified';

/**
 * True for every UTXO Bitcoin currency SwapSha configures, on either chain
 * (BLAKE2b "BTC" or SHA-256 "SHA256", Blueprint D27), whatever its symbol.
 * Code that Boltz keys on the literal 'BTC' uses this instead.
 */
export const isSwapshaBitcoinCurrency = (symbol: string): boolean =>
  modes.has(symbol);
