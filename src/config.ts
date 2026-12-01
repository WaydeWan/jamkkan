import { defineChain } from 'viem';
import type { Address } from 'viem';

export type Asset = 'WHSK' | 'WETH' | 'WBTC';
export type Side = 'buy' | 'sell';
export const ASSETS: readonly Asset[] = ['WHSK', 'WETH', 'WBTC'];
export const SIDES: readonly Side[] = ['buy', 'sell'];

/** Public nodes of HSK Chain mainnet, tried in this order. */
export const HSK_RPCS = process.env.HSK_RPC_URL ? [process.env.HSK_RPC_URL] : ['https://mainnet.hsk.xyz', 'https://mainnet02.hashkeychain.net'];

export const hskChain = defineChain({
  id: 177,
  name: 'HashKey Chain',
  nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: HSK_RPCS } },
  blockExplorers: { default: { name: 'Blockscout', url: 'https://hsk.blockscout.com' } },
});

export const USDT: Address = '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029';
export const PERMIT2: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const FACTORY: Address = '0x972cA9D1662F5e029cD18327D29026532E84c742';
export const QUOTER_V2: Address = '0x1095A23A4812185344D9abd5143191D8a3A7E36f';

export interface Market {
  asset: Asset;
  token: Address;
  decimals: number;
  pool: Address;
  /** exchange symbols, USDT quoted */
  exchanges: Partial<Record<'binance' | 'gate' | 'hashkey' | 'kucoin' | 'mexc', string>>;
}

// HSKSwap (Uniswap V3 fork, 0.3% fee), checked on chain in November 2026
export const MARKETS: Record<Asset, Market> = {
  WHSK: {
    asset: 'WHSK', token: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1', decimals: 18,
    pool: '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC',
    exchanges: { gate: 'HSK_USDT', mexc: 'HSKUSDT', kucoin: 'HSK-USDT', hashkey: 'HSKUSDT' },
  },
  WETH: {
    asset: 'WETH', token: '0xefd4bC9afD210517803f293ABABd701CaeeCdfd0', decimals: 18,
    pool: '0xb92b79ed6b370D5cFee2E14B1D0983C258304C16',
    exchanges: { binance: 'ETHUSDT', gate: 'ETH_USDT', hashkey: 'ETHUSDT' },
  },
  WBTC: {
    asset: 'WBTC', token: '0x6119CA49a79f5825C8B345F8d7aC36B272565b14', decimals: 8,
    pool: '0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A',
    exchanges: { binance: 'BTCUSDT', gate: 'BTC_USDT', hashkey: 'BTCUSDT' },
  },
};

export const POOL_FEE = 3000;
export const WINDOWS = [30, 60, 120, 240, 480] as const; // minutes a price can be held
