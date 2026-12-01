// Exchange prices. The parsers follow the public ticker endpoints we already use in our other entry, Nunchi.
import { ASSETS, MARKETS } from './config.ts';
import type { Asset } from './config.ts';

type Exchange = 'binance' | 'gate' | 'hashkey' | 'kucoin' | 'mexc';
export interface Reference { mid: number; sources: number; spreadBps: number; at: number }
/** Where the agent gets exchange prices and volatility; tests bring their own. */
export interface Feeds {
  references(): Promise<Record<Asset, Reference | null>>;
  vols(): Promise<Record<Asset, number | null>>;
}

const URLS: Record<Exchange, (s: string) => string> = {
  binance: s => `https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=${s}`,
  gate: s => `https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${s}`,
  hashkey: s => `https://api-glb.hashkey.com/quote/v1/ticker/bookTicker?symbol=${s}`,
  kucoin: s => `https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=${s}`,
  mexc: s => `https://api.mexc.com/api/v3/ticker/bookTicker?symbol=${s}`,
};

export function parseTicker(exchange: Exchange, body: any): { bid: number; ask: number } {
  const first = Array.isArray(body) ? body[0] : body;
  const [bid, ask] = exchange === 'gate' ? [first.highest_bid, first.lowest_ask]
    : exchange === 'hashkey' ? [first.b, first.a]
    : exchange === 'kucoin' ? [first.data.bestBid, first.data.bestAsk]
    : [first.bidPrice, first.askPrice];
  const out = { bid: Number(bid), ask: Number(ask) };
  if (!(out.bid > 0) || !(out.ask >= out.bid)) throw new Error(`bad ticker from ${exchange}`);
  return out;
}

/** Median of fresh quotes with a sane spread; null when fewer than two exchanges agree. */
export function reference(quotes: { bid: number; ask: number }[], at: number): Reference | null {
  const mids = quotes.filter(q => q.ask - q.bid <= 0.01 * q.ask).map(q => (q.bid + q.ask) / 2).sort((a, b) => a - b);
  if (mids.length < 2) return null;
  const m = mids.length >> 1;
  const mid = mids.length % 2 ? mids[m] : (mids[m - 1] + mids[m]) / 2;
  const spreadBps = (mids[mids.length - 1] - mids[0]) / mid * 1e4;
  return { mid, sources: mids.length, spreadBps, at };
}

async function ticker(exchange: Exchange, symbol: string): Promise<{ bid: number; ask: number } | null> {
  try {
    const r = await fetch(URLS[exchange](symbol), { signal: AbortSignal.timeout(4000), headers: { 'user-agent': 'market-watch/1.0' } });
    return r.ok ? parseTicker(exchange, await r.json()) : null;
  } catch {
    return null;
  }
}

export async function readReferences(now = Date.now()): Promise<Record<Asset, Reference | null>> {
  const rows = await Promise.all(ASSETS.map(async asset => {
    const quotes = await Promise.all(Object.entries(MARKETS[asset].exchanges).map(([x, s]) => ticker(x as Exchange, s)));
    return [asset, reference(quotes.filter(q => q !== null), now)] as const;
  }));
  return Object.fromEntries(rows) as Record<Asset, Reference | null>;
}

const KLINES: Record<Asset, string> = {
  WHSK: 'https://api.mexc.com/api/v3/klines?symbol=HSKUSDT&interval=5m&limit=288',
  WETH: 'https://data-api.binance.vision/api/v3/klines?symbol=ETHUSDT&interval=5m&limit=288',
  WBTC: 'https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&limit=288',
};

/** Realised volatility of the last 24 hours in bps per square-root hour, from five-minute closes. */
export function hourlyVol(closes: number[]): number | null {
  if (closes.length < 100) return null;
  let sum = 0;
  for (let i = 1; i < closes.length; i++) sum += (Math.log(closes[i] / closes[i - 1]) * 1e4) ** 2;
  return Math.sqrt(sum / ((closes.length - 1) / 12));
}

export async function readVols(): Promise<Record<Asset, number | null>> {
  const rows = await Promise.all(ASSETS.map(async asset => {
    try {
      const r = await fetch(KLINES[asset], { signal: AbortSignal.timeout(6000), headers: { 'user-agent': 'market-watch/1.0' } });
      const body = await r.json() as unknown[][];
      return [asset, hourlyVol(body.map(k => Number(k[4])))] as const;
    } catch {
      return [asset, null] as const;
    }
  }));
  return Object.fromEntries(rows) as Record<Asset, number | null>;
}

export const liveFeeds: Feeds = { references: readReferences, vols: readVols };
