import { CompiledContract } from '@midnight-ntwrk/midnight-js-protocol/compact-js';
import {
  initializeMidnightProviders,
  inMemoryPrivateStateProvider,
  type ContractConfiguration,
  type MidnightWalletProvider,
} from '@midnight-ntwrk/testkit-js';
import type { PrivateStateId } from '@midnight-ntwrk/midnight-js-types';
import { Contract, ledger, pureCircuits } from '../managed/authorized-action/contract/index.js';
import { CONTRACT_TAG, env, PRIVATE_STATE_STORE, ZK_CONFIG_PATH } from './config.js';
import { type AuthPrivateState, witnesses } from './witnesses.js';

// The compiled Compact contract, bound to its witness implementation and on-disk ZK assets.
export const compiledContract = CompiledContract.make(CONTRACT_TAG, Contract).pipe(
  CompiledContract.withWitnesses(witnesses),
  CompiledContract.withCompiledFileAssets(ZK_CONFIG_PATH),
);

const contractConfig: ContractConfiguration = {
  privateStateStoreName: PRIVATE_STATE_STORE,
  zkConfigPath: ZK_CONFIG_PATH,
};

/** The contract's callable circuits. */
export type CircuitId = 'register' | 'act';

// The private state provider is in-memory: each process sets its own secret, avoiding
// LevelDB locks when several providers are built in one process.
export function buildProviders(walletProvider: MidnightWalletProvider) {
  return {
    ...initializeMidnightProviders<CircuitId, AuthPrivateState>(walletProvider, env, contractConfig),
    privateStateProvider: inMemoryPrivateStateProvider<PrivateStateId, AuthPrivateState>(),
  };
}

export { ledger, pureCircuits };
