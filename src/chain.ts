import { createPublicClient, createWalletClient, encodeAbiParameters, formatUnits, hashTypedData, http, keccak256, parseUnits, toHex } from 'viem';
import type { Account, Address, Hex, PublicClient, WalletClient } from 'viem';
import { deskAbi, poolAbi, quoterAbi } from './abi.ts';
import { ASSETS, HSK_RPCS, MARKETS, PERMIT2, POOL_FEE, QUOTER_V2, USDT, hskChain } from './config.ts';
import type { Asset, Side } from './config.ts';
import type { Reference } from './feeds.ts';

export async function rpcCall(url: string, method: string, params: unknown[]): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`);
  const body = await r.json() as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** The first public node that answers, and its newest block. */
export async function workingRpc(urls: readonly string[] = HSK_RPCS): Promise<{ url: string; head: number }> {
  let last = 'no address';
  for (const url of urls) {
    try { return { url, head: Number(BigInt(await rpcCall(url, 'eth_blockNumber', []))) }; } catch (error) { last = (error as Error).message; }
  }
  throw new Error(`No HSK Chain node answers (${last}). Set HSK_RPC_URL to another one.`);
}

export function clients(rpcUrl: string): PublicClient {
  return createPublicClient({ chain: hskChain, transport: http(rpcUrl, { batch: true, retryCount: 2, timeout: 20_000 }) }) as PublicClient;
}

export function wallet(rpcUrl: string, account: Account): WalletClient {
  return createWalletClient({ account, chain: hskChain, transport: http(rpcUrl, { timeout: 60_000 }) });
}

export const usdt = (n: number): bigint => parseUnits(n.toFixed(6), 6);
export const fromUsdt = (n: bigint): number => Number(formatUnits(n, 6));
export const units = (asset: Asset, n: number): bigint => parseUnits(n.toFixed(Math.min(12, MARKETS[asset].decimals)), MARKETS[asset].decimals);
export const fromUnits = (asset: Asset, n: bigint): number => Number(formatUnits(n, MARKETS[asset].decimals));

/** Output of an exact-input swap right now, fee and price impact included. */
export async function quoteOut(client: PublicClient, asset: Asset, side: Side, amountIn: bigint): Promise<bigint> {
  const { token } = MARKETS[asset];
  const [tokenIn, tokenOut] = side === 'buy' ? [USDT, token] : [token, USDT];
  const { result } = await client.simulateContract({
    address: QUOTER_V2, abi: quoterAbi, functionName: 'quoteExactInputSingle',
    args: [{ tokenIn, tokenOut, amountIn, fee: POOL_FEE, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

export interface MarketRow {
  asset: Asset;
  ref: Reference | null;
  poolMid: number | null;
  /** USDT per token when spending the order size, all costs included */
  buyPrice: number | null;
  sellPrice: number | null;
  /** better than the exchange by this many bps; negative means worse */
  buyEdge: number | null;
  sellEdge: number | null;
}

export async function readMarkets(client: PublicClient, sizeUsdt: number, refs: Record<Asset, Reference | null>): Promise<MarketRow[]> {
  return Promise.all(ASSETS.map(async (asset): Promise<MarketRow> => {
    const m = MARKETS[asset];
    const ref = refs[asset];
    try {
      const [slot0, token0] = await Promise.all([
        client.readContract({ address: m.pool, abi: poolAbi, functionName: 'slot0' }),
        client.readContract({ address: m.pool, abi: poolAbi, functionName: 'token0' }),
      ]);
      const ratio = (Number(slot0[0]) / 2 ** 96) ** 2;
      const assetFirst = token0.toLowerCase() === m.token.toLowerCase();
      const poolMid = (assetFirst ? ratio : 1 / ratio) * 10 ** (m.decimals - 6);
      const bought = fromUnits(asset, await quoteOut(client, asset, 'buy', usdt(sizeUsdt)));
      const qty = sizeUsdt / (ref?.mid ?? poolMid);
      const sold = fromUsdt(await quoteOut(client, asset, 'sell', units(asset, qty)));
      const buyPrice = sizeUsdt / bought;
      const sellPrice = sold / qty;
      return {
        asset, ref, poolMid, buyPrice, sellPrice,
        buyEdge: ref ? (ref.mid / buyPrice - 1) * 1e4 : null,
        sellEdge: ref ? (sellPrice / ref.mid - 1) * 1e4 : null,
      };
    } catch {
      return { asset, ref, poolMid: null, buyPrice: null, sellPrice: null, buyEdge: null, sellEdge: null };
    }
  }));
}

// ---------------------------------------------------------------- signed messages

export interface Quote {
  trader: Address; asset: Address; buy: boolean; amountIn: bigint; minOut: bigint; fee: bigint; minFee: bigint;
  window: number; deadline: number; salt: Hex;
}

export function quoteTypedData(desk: Address, quote: Quote) {
  return {
    domain: { name: 'Jamkkan', version: '1', chainId: hskChain.id, verifyingContract: desk },
    types: {
      Quote: [
        { name: 'trader', type: 'address' }, { name: 'asset', type: 'address' }, { name: 'buy', type: 'bool' },
        { name: 'amountIn', type: 'uint128' }, { name: 'minOut', type: 'uint128' }, { name: 'fee', type: 'uint96' },
        { name: 'minFee', type: 'uint96' }, { name: 'window', type: 'uint32' }, { name: 'deadline', type: 'uint40' },
        { name: 'salt', type: 'bytes32' },
      ],
    },
    primaryType: 'Quote',
    message: quote,
  } as const;
}

export interface TakeRequest { holdId: bigint; tokenIn: Address; price: bigint; tokenOut: Address; held: bigint; desk: Address; nonce: bigint; deadline: bigint }

/** What the person signs to say yes: pay exactly this, receive exactly that, for this one hold. */
export function takeTypedData(r: TakeRequest) {
  return {
    domain: { name: 'Permit2', chainId: hskChain.id, verifyingContract: PERMIT2 },
    types: {
      PermitWitnessTransferFrom: [
        { name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Take' },
      ],
      TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
      Take: [{ name: 'holdId', type: 'uint256' }, { name: 'tokenOut', type: 'address' }, { name: 'amountOut', type: 'uint256' }],
    },
    primaryType: 'PermitWitnessTransferFrom',
    message: {
      permitted: { token: r.tokenIn, amount: r.price }, spender: r.desk, nonce: r.nonce, deadline: r.deadline,
      witness: { holdId: r.holdId, tokenOut: r.tokenOut, amountOut: r.held },
    },
  } as const;
}

export const takeDigest = (r: TakeRequest): Hex => hashTypedData(takeTypedData(r));

/** Deterministic JSON: sorted keys, no spaces. The hash of the agent's facts goes on chain with every hold. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

export const factsHash = (facts: unknown): Hex => keccak256(toHex(canonical(facts)));

// ---------------------------------------------------------------- desk reads

export const STATUS = ['none', 'open', 'taken', 'cashedOut', 'letGo'] as const;

export interface ChainHold {
  trader: Address; openedAt: number; expiry: number; status: typeof STATUS[number]; buy: boolean; asset: Address;
  minFee: bigint; price: bigint; held: bigint; fee: bigint; usdtSize: bigint;
}

export async function readHold(client: PublicClient, desk: Address, id: bigint): Promise<ChainHold> {
  const r = await client.readContract({ address: desk, abi: deskAbi, functionName: 'holds', args: [id] }) as unknown as
    [Address, number, number, number, boolean, Address, bigint, bigint, bigint, bigint, bigint, boolean];
  return {
    trader: r[0], openedAt: Number(r[1]), expiry: Number(r[2]), status: STATUS[Number(r[3])], buy: r[4], asset: r[5],
    minFee: r[6], price: r[7], held: r[8], fee: r[9], usdtSize: r[10],
  };
}

export async function readPurse(client: PublicClient, desk: Address, trader: Address) {
  const r = await client.readContract({ address: desk, abi: deskAbi, functionName: 'purses', args: [trader] }) as unknown as
    [bigint, Address, number, number, bigint, bigint, bigint, bigint];
  return {
    balance: r[0], agent: r[1], agentUntil: Number(r[2]), day: Number(r[3]), maxFeePerHold: r[4], maxFeePerDay: r[5],
    spentToday: r[6], maxHoldUsdt: r[7],
  };
}

export const randomSalt = (): Hex => keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }],
  [BigInt(Date.now()), BigInt(Math.floor(Math.random() * 2 ** 52))]));
