import { WebSocket } from 'ws';
// The wallet facade uses apollo GraphQL subscriptions over WebSocket. In Node we
// must provide a WebSocket implementation globally (matches midnight-local-dev).
// @ts-expect-error - assigning the ws implementation to the global
globalThis.WebSocket = WebSocket;

import * as ledger from '@midnight-ntwrk/midnight-js-protocol/ledger';
import {
  FluentWalletBuilder,
  MidnightWalletProvider,
  type EnvironmentConfiguration,
} from '@midnight-ntwrk/testkit-js';
import type { Logger } from 'pino';
import * as Rx from 'rxjs';
import { ttl } from './config.js';

const NIGHT = ledger.nativeToken().raw;

// MidnightWalletProvider.build() defaults additionalFeeOverhead to 5e20 Specks, larger
// than a freshly-funded local wallet's DUST, so transactions fail with "could not balance
// dust". Use the smaller overhead that midnight-local-dev uses.
const ADDITIONAL_FEE_OVERHEAD = 300_000_000_000_000n;

export interface Balances {
  night: bigint;
  dust: bigint;
}

/** Build a wallet provider from a hex seed and return it once synced. */
export async function buildWallet(
  env: EnvironmentConfiguration,
  seed: string,
  logger: Logger,
  opts: { requireDust?: boolean } = {},
): Promise<MidnightWalletProvider> {
  // Build via FluentWalletBuilder so we can override the dust fee overhead, then wrap in
  // MidnightWalletProvider, which implements midnight-js's WalletProvider.
  const { wallet, seeds, keystore } = await FluentWalletBuilder.forEnvironment(env)
    .withSeed(seed)
    .withDustOptions({
      ledgerParams: ledger.LedgerParameters.initialParameters(),
      additionalFeeOverhead: ADDITIONAL_FEE_OVERHEAD,
      feeBlocksMargin: 5,
    })
    .buildWithoutStarting();

  const provider = await MidnightWalletProvider.withWallet(
    logger,
    env,
    wallet,
    ledger.ZswapSecretKeys.fromSeed(seeds.shielded),
    ledger.DustSecretKey.fromSeed(seeds.dust),
    keystore,
  );

  // start(true) waits for shielded funds from a faucet the local devnet does not have,
  // so sync ourselves instead.
  await provider.start(false);
  await provider.wallet.waitForSyncedState();
  // Fee-paying wallets must have their DUST balance loaded before they transact.
  if (opts.requireDust) await waitForDust(provider, logger);
  return provider;
}

/** The subset of the wallet state this example reads. */
interface BalanceState {
  unshielded?: { balances: Record<string, bigint> };
  shielded?: { balances: Record<string, bigint> };
  dust?: { balance: (at: Date) => bigint };
}

function balancesOf(state: BalanceState): Balances {
  const night = (state.unshielded?.balances[NIGHT] ?? 0n) + (state.shielded?.balances[NIGHT] ?? 0n);
  const dust = state.dust?.balance(new Date()) ?? 0n;
  return { night, dust };
}

export async function getBalances(provider: MidnightWalletProvider): Promise<Balances> {
  const state = await Rx.firstValueFrom(provider.wallet.state().pipe(Rx.filter((s) => s.isSynced)));
  return balancesOf(state);
}

/** Wait until the wallet has synced and holds NIGHT > 0. */
export async function waitForNight(provider: MidnightWalletProvider, logger: Logger): Promise<bigint> {
  return Rx.firstValueFrom(
    provider.wallet.state().pipe(
      Rx.throttleTime(5_000),
      Rx.filter((s) => s.isSynced),
      Rx.tap((s) => logger.info(`waiting for NIGHT… current: ${balancesOf(s).night}`)),
      Rx.map((s) => balancesOf(s).night),
      Rx.filter((night) => night > 0n),
    ),
  );
}

/** Wait until the wallet has DUST > 0 (i.e. DUST has been generated after registration). */
export async function waitForDust(provider: MidnightWalletProvider, logger: Logger): Promise<bigint> {
  return Rx.firstValueFrom(
    provider.wallet.state().pipe(
      Rx.throttleTime(5_000),
      Rx.filter((s) => s.isSynced),
      Rx.tap((s) => logger.info(`waiting for DUST… current: ${balancesOf(s).dust}`)),
      Rx.map((s) => balancesOf(s).dust),
      Rx.filter((dust) => dust > 0n),
    ),
  );
}

export async function getUnshieldedAddress(provider: MidnightWalletProvider) {
  return provider.wallet.unshielded.getAddress();
}

/** Transfer unshielded NIGHT. The sender pays its own DUST fees (default balancing). */
export async function transferNight(
  from: MidnightWalletProvider,
  toAddress: Awaited<ReturnType<typeof getUnshieldedAddress>>,
  amount: bigint,
): Promise<string> {
  const recipe = await from.wallet.transferTransaction(
    [{ type: 'unshielded', outputs: [{ type: NIGHT, receiverAddress: toAddress, amount }] }],
    { shieldedSecretKeys: from.zswapSecretKeys, dustSecretKey: from.dustSecretKey },
    { ttl: ttl() },
  );
  const signed = await from.wallet.signRecipe(recipe, (payload) => from.unshieldedKeystore.signData(payload));
  const finalized = await from.wallet.finalizeRecipe(signed);
  return from.wallet.submitTransaction(finalized);
}

/**
 * Register the wallet's unshielded NIGHT UTXOs for DUST generation, then wait for DUST
 * to appear. Required before a wallet can pay any transaction fees.
 */
export async function registerNightForDust(provider: MidnightWalletProvider, logger: Logger): Promise<bigint> {
  const state = await Rx.firstValueFrom(provider.wallet.state().pipe(Rx.filter((s) => s.isSynced)));

  const unregistered = (state.unshielded?.availableCoins ?? []).filter(
    (coin) => coin.meta.registeredForDustGeneration === false,
  );

  if (unregistered.length === 0) {
    const dust = balancesOf(state).dust;
    logger.info(`no unregistered NIGHT UTXOs; current DUST: ${dust}`);
    return dust;
  }

  // A registration pays its own fee out of the DUST its UTXOs have generated so far.
  // Freshly received NIGHT has generated none yet, so registering immediately throws
  // "Insufficient generated dust to cover registration fee" (and would fail on-chain with
  // BalanceCheckOverspend) — wait until the projected DUST covers the estimated fee.
  const { fee } = await provider.wallet.estimateRegistration(unregistered);
  logger.info(`waiting for ${unregistered.length} NIGHT UTXO(s) to generate the ${fee} DUST registration fee…`);
  await provider.wallet.waitForGeneratedDust(unregistered, fee);

  logger.info(`registering ${unregistered.length} NIGHT UTXO(s) for DUST generation…`);
  const recipe = await provider.wallet.registerNightUtxosForDustGeneration(
    unregistered,
    provider.unshieldedKeystore.getPublicKey(),
    (payload) => provider.unshieldedKeystore.signData(payload),
  );
  const finalized = await provider.wallet.finalizeRecipe(recipe);
  const txId = await provider.wallet.submitTransaction(finalized);
  logger.info(`DUST registration submitted: ${txId}`);

  return waitForDust(provider, logger);
}

export async function shutdown(provider: MidnightWalletProvider): Promise<void> {
  try {
    await provider.wallet.stop();
  } catch {
    // ignore shutdown errors
  }
}
