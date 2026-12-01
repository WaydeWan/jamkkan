// What a hold costs (the writer) and whether it is worth it (the agent). Both work from the same public
// 30-day statistics, see research/export_stats.py and docs/RESEARCH.md for the replay behind these rules.
import { readFileSync } from 'node:fs';
import type { Asset, Side } from './config.ts';
import { WINDOWS } from './config.ts';

export interface MarketStats {
  samples: number;
  days: number;
  sigmaPerHour: number;
  lossPerHour: number | null;
  wait: Record<string, { mean: number; p95: number; gone: number }>;
}

export interface Stats {
  size: number;
  asOf: number;
  load: number;
  floorBpsPerHour: number;
  risk: number;
  horizons: number[];
  markets: Record<string, MarketStats>;
}

export const stats = JSON.parse(readFileSync(new URL('./data/stats.json', import.meta.url), 'utf8')) as Stats;

export const statsOf = (asset: Asset, side: Side, s: Stats = stats): MarketStats => s.markets[`${asset}:${side}`];

/** The share of the window's fee that is charged even for an instant answer. */
export const MIN_SHARE = 0.1;
export const MIN_FEE_USDT = 0.01;
/** The contract keeps at least this much of the size; a little more, because a sell hold's size is known after the swap. */
export const KEPT_BPS = 1.01;

/** Fee in bps per hour: twice what a strategic trader cost the writer per hour over the last 30 days, scaled
 * up when the exchange is more volatile than its own 30-day normal, never under the floor, and more for an order
 * that is hardly better than the exchanges. An order that is worse than the exchanges is not held at all: whoever
 * opened and dropped it would leave the desk with the difference (Engine.price). */
export function feeRate(asset: Asset, side: Side, edgeBps: number, sigmaNow: number | null, s: Stats = stats): number {
  const m = statsOf(asset, side, s);
  const heat = sigmaNow === null ? 1 : Math.max(1, sigmaNow / m.sigmaPerHour);
  const base = m.lossPerHour === null ? 5 : s.load * m.lossPerHour * heat;
  return Math.max(s.floorBpsPerHour, base, edgeBps < 20 ? base + m.sigmaPerHour * 0.2 : 0);
}

export interface HoldPrice {
  ratePerHour: number;
  windowMin: number;
  feeBps: number;
  feeUsdt: number;
  minFeeUsdt: number;
}

export function priceHold(asset: Asset, side: Side, sizeUsdt: number, windowMin: number, edgeBps: number, sigmaNow: number | null, s: Stats = stats): HoldPrice {
  if (edgeBps < 0) throw new RangeError('an order worse than the exchanges has no price');
  const ratePerHour = feeRate(asset, side, edgeBps, sigmaNow, s);
  const feeBps = ratePerHour * windowMin / 60;
  const kept = Math.max(MIN_FEE_USDT, sizeUsdt * KEPT_BPS / 1e4);
  const feeUsdt = Math.max(kept, sizeUsdt * feeBps / 1e4);
  return { ratePerHour, windowMin, feeBps, feeUsdt, minFeeUsdt: Math.max(kept, feeUsdt * MIN_SHARE) };
}

/** Smallest window that covers about twice the expected answer time. */
export function windowFor(expectedMin: number, maxWindowMin: number): number {
  const allowed = WINDOWS.filter(w => w <= maxWindowMin);
  return allowed.find(w => w >= 2 * expectedMin) ?? allowed[allowed.length - 1] ?? WINDOWS[0];
}

export interface WaitCost { horizonMin: number; mean: number; p95: number; gone: number; weighted: number }

/** What waiting about this long cost over the last 30 days, in bps of the order. */
export function waitCost(asset: Asset, side: Side, minutes: number, s: Stats = stats): WaitCost | null {
  const m = statsOf(asset, side, s);
  const known = s.horizons.filter(h => m.wait[String(h)]);
  if (!known.length) return null;
  const horizonMin = known.reduce((a, b) => Math.abs(Math.log(b / minutes)) < Math.abs(Math.log(a / minutes)) ? b : a);
  const w = m.wait[String(horizonMin)];
  return { horizonMin, ...w, weighted: w.mean + s.risk * Math.max(0, w.p95 - w.mean) };
}

export type Choice = 'hold' | 'ask' | 'skip';

export interface Decision {
  choice: Choice;
  why: 'worth-it' | 'fee-too-high' | 'no-edge' | 'not-allowed';
  edgeBps: number;
  expectedMin: number;
  price: HoldPrice | null;
  /** fee for the expected answer time, bps */
  expectedFeeBps: number | null;
  wait: WaitCost | null;
}

/** Hold, ask without a hold, or leave it. */
export function decide(input: {
  asset: Asset; side: Side; sizeUsdt: number; edgeBps: number; minEdgeBps: number;
  expectedMin: number; maxWindowMin: number; sigmaNow: number | null; allowed: boolean;
}, s: Stats = stats): Decision {
  const { asset, side, sizeUsdt, edgeBps, expectedMin } = input;
  const base = { edgeBps, expectedMin, price: null, expectedFeeBps: null, wait: null };
  if (!input.allowed) return { choice: 'skip', why: 'not-allowed', ...base };
  if (edgeBps < input.minEdgeBps) return { choice: 'skip', why: 'no-edge', ...base };
  const windowMin = windowFor(expectedMin, input.maxWindowMin);
  const price = priceHold(asset, side, sizeUsdt, windowMin, edgeBps, input.sigmaNow, s);
  const expectedFeeBps = price.feeBps * Math.max(MIN_SHARE, Math.min(1, expectedMin / windowMin));
  const wait = waitCost(asset, side, expectedMin, s);
  const worth = wait === null || wait.weighted > expectedFeeBps;
  return { choice: worth ? 'hold' : 'ask', why: worth ? 'worth-it' : 'fee-too-high', ...base, price, expectedFeeBps, wait };
}
