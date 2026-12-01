import { ASSETS, WINDOWS } from './config.ts';
import type { Asset } from './config.ts';
import { SEOUL } from './person.ts';
import type { Clock } from './person.ts';

export interface Settings {
  assets: Asset[];
  sides: 'both' | 'buy' | 'sell';
  /** order size in USDT */
  sizeUsdt: number;
  /** better than the exchange by at least this much, all costs included */
  minEdgeBps: number;
  /** how often the agent may bother the person */
  questionsPerDay: number;
  /** most it may spend on asking in a day, USDT */
  feeBudgetPerDay: number;
  maxWindowMin: number;
  /** when nobody answers: cash the hold out if it is ahead by at least this much, USDT */
  autoCashOut: boolean;
  minGainUsdt: number;
  clock: Clock;
}

export const DEFAULTS: Settings = {
  assets: [...ASSETS], sides: 'both', sizeUsdt: 100, minEdgeBps: 20, questionsPerDay: 8, feeBudgetPerDay: 2,
  maxWindowMin: 480, autoCashOut: true, minGainUsdt: 0.1, clock: SEOUL,
};

const number = (v: unknown, lo: number, hi: number, name: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`${name} must be between ${lo} and ${hi}`);
  return v;
};

/** Applies a partial change and returns the full, checked settings. Unknown keys are refused. */
export function applySettings(current: Settings, change: Record<string, unknown>): Settings {
  const next: Settings = { ...current, clock: { ...current.clock }, assets: [...current.assets] };
  for (const [key, value] of Object.entries(change)) {
    switch (key) {
      case 'assets': {
        if (!Array.isArray(value) || !value.length || value.some(a => !ASSETS.includes(a))) throw new Error('assets must be some of WHSK, WETH, WBTC');
        next.assets = ASSETS.filter(a => value.includes(a));
        break;
      }
      case 'sides':
        if (value !== 'both' && value !== 'buy' && value !== 'sell') throw new Error('sides must be both, buy or sell');
        next.sides = value;
        break;
      case 'sizeUsdt': next.sizeUsdt = number(value, 10, 500, 'sizeUsdt'); break; // 500 is what the person let the agent hold
      case 'minEdgeBps': next.minEdgeBps = number(value, 5, 500, 'minEdgeBps'); break;
      case 'questionsPerDay': next.questionsPerDay = Math.round(number(value, 0, 48, 'questionsPerDay')); break;
      case 'feeBudgetPerDay': next.feeBudgetPerDay = number(value, 0, 20, 'feeBudgetPerDay'); break;
      case 'maxWindowMin':
        if (!WINDOWS.includes(value as never)) throw new Error(`maxWindowMin must be one of ${WINDOWS.join(', ')}`);
        next.maxWindowMin = value as number;
        break;
      case 'autoCashOut':
        if (typeof value !== 'boolean') throw new Error('autoCashOut must be true or false');
        next.autoCashOut = value;
        break;
      case 'minGainUsdt': next.minGainUsdt = number(value, 0, 100, 'minGainUsdt'); break;
      case 'quietFrom': next.clock.quietFrom = Math.round(number(value, 0, 1439, 'quietFrom')); break;
      case 'quietTo': next.clock.quietTo = Math.round(number(value, 0, 1439, 'quietTo')); break;
      case 'utcOffsetMin': next.clock.utcOffsetMin = Math.round(number(value, -720, 840, 'utcOffsetMin')); break;
      default: throw new Error(`unknown setting ${key}`);
    }
  }
  return next;
}
