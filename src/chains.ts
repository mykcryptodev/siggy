export interface ChainConfig {
  chainId: number;
  name: string;
  shortName: string;
  explorerBaseUrl: string;
  rpcUrl: string;
  nativeCurrency: string;
  safePrefix: string;
}

export const CHAINS: Record<number, ChainConfig> = {
  1: {
    chainId: 1,
    name: 'Ethereum',
    shortName: 'eth',
    explorerBaseUrl: 'https://etherscan.io',
    rpcUrl: 'https://ethereum-rpc.publicnode.com',
    nativeCurrency: 'ETH',
    safePrefix: 'eth',
  },
  8453: {
    chainId: 8453,
    name: 'Base',
    shortName: 'base',
    explorerBaseUrl: 'https://basescan.org',
    rpcUrl: 'https://base-rpc.publicnode.com',
    nativeCurrency: 'ETH',
    safePrefix: 'base',
  },
  10: {
    chainId: 10,
    name: 'Optimism',
    shortName: 'oeth',
    explorerBaseUrl: 'https://optimistic.etherscan.io',
    rpcUrl: 'https://optimism-rpc.publicnode.com',
    nativeCurrency: 'ETH',
    safePrefix: 'oeth',
  },
  42161: {
    chainId: 42161,
    name: 'Arbitrum',
    shortName: 'arb1',
    explorerBaseUrl: 'https://arbiscan.io',
    rpcUrl: 'https://arb1.arbitrum.io/rpc',
    nativeCurrency: 'ETH',
    safePrefix: 'arb1',
  },
  137: {
    chainId: 137,
    name: 'Polygon',
    shortName: 'matic',
    explorerBaseUrl: 'https://polygonscan.com',
    rpcUrl: 'https://polygon-bor-rpc.publicnode.com',
    nativeCurrency: 'MATIC',
    safePrefix: 'matic',
  },
  4663: {
    chainId: 4663,
    name: 'Robinhood Chain',
    shortName: 'robinhood',
    explorerBaseUrl: 'https://robinhoodchain.blockscout.com',
    rpcUrl: 'https://rpc.mainnet.chain.robinhood.com',
    nativeCurrency: 'ETH',
    safePrefix: 'robinhood',
  },
  100: {
    chainId: 100,
    name: 'Gnosis',
    shortName: 'gno',
    explorerBaseUrl: 'https://gnosisscan.io',
    rpcUrl: 'https://gnosis-rpc.publicnode.com',
    nativeCurrency: 'xDAI',
    safePrefix: 'gno',
  },
};

export const SUPPORTED_CHAIN_IDS = Object.keys(CHAINS).map(Number);

export function getChain(chainId: number): ChainConfig {
  const chain = CHAINS[chainId];
  if (!chain) {
    throw new Error(`Unsupported chain ID: ${chainId}`);
  }
  return chain;
}

export function getSafeAppUrl(safeAddress: string, chainId: number): string {
  const chain = getChain(chainId);
  return `https://app.safe.global/transactions/queue?safe=${chain.safePrefix}:${safeAddress}`;
}

export function getExplorerTxUrl(txHash: string, chainId: number): string {
  const chain = getChain(chainId);
  return `${chain.explorerBaseUrl}/tx/${txHash}`;
}
