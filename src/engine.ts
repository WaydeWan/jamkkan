// The loop: read markets, decide (hold, just ask, leave it), open holds with the asking purse, wait for the
// person, cash out or let go when nobody answers. The engine's key can only do what HoldDesk lets an agent do.
import type { Hex } from 'viem';
import type { Fork } from './fork.ts';
import { balances } from './fork.ts';
import { ASSETS, MARKETS, USDT } from './config.ts';
import type { Asset, Side } from './config.ts';
import {
  canonical, factsHash, fromUnits, fromUsdt, quoteOut, quoteTypedData, randomSalt, readHold, readMarkets, readPurse, takeTypedData, units, usdt,
} from './chain.ts';
import type { MarketRow } from './chain.ts';
import { readReferences, readVols } from './feeds.ts';
import type { Reference } from './feeds.ts';
import { decide, priceHold } from './pricing.ts';
import type { Decision } from './pricing.ts';
import { expectedDelay } from './person.ts';
import { DEFAULTS, applySettings } from './settings.ts';
import type { Settings } from './settings.ts';

export type CardStatus = 'open' | 'asking' | 'taken' | 'cashedOut' | 'letGo' | 'declined';

export interface Card {
  id: number;
  /** id on chain; null while a question has no hold behind it */
  holdId: number | null;
  asset: Asset;
  side: Side;
  status: CardStatus;
  sizeUsdt: number;
  /** what the person pays and receives, in human units */
  pay: number;
  receive: number;
  payToken: string;
  receiveToken: string;
  /** USDT per token */
  price: number;
  exchange: number;
  edgeBps: number;
  fee: number;
  minFee: number;
  ratePerHour: number;
  windowMin: number;
  openedAt: number;
  expiry: number;
  decision: Decision;
  facts: Record<string, unknown>;
  reason: Hex;
  headline?: string;
  note?: string;
  openTx?: Hex;
  closeTx?: Hex;
  /** live figures */
  nowPrice?: number;
  gainNow?: number;
  feeNow?: number;
  /** final figures */
  closedAt?: number;
  answerMin?: number;
  feePaid?: number;
  poolPriceThen?: number;
  savedUsdt?: number;
  gain?: number;
}

export interface Note { at: number; kind: string; data: Record<string, unknown> }

export interface Writer { write(input: { candidate: Card; market: MarketRow[]; settings: Settings }): Promise<{ ask: boolean; headline: string; note: string } | null> }

const COOLDOWN_S = 4 * 3600;      // the same market and direction
const BREATHER_S = 12 * 60;       // between any two questions

export class Engine {
  settings: Settings = DEFAULTS;
  market: MarketRow[] = [];
  refs: Record<Asset, Reference | null> = { WHSK: null, WETH: null, WBTC: null };
  vols: Record<Asset, number | null> = { WHSK: null, WETH: null, WBTC: null };
  cards: Card[] = [];
  notes: Note[] = [];
  decisions: Record<string, Decision & { at: number }> = {};
  answers: number[] = [];
  wallet: Record<string, number> = {};
  desk: Record<string, number> = {};
  purse = { balance: 0, spentToday: 0, maxFeePerDay: 0, maxFeePerHold: 0, maxHoldUsdt: 0 };
  earned = 0;
  openUsdt = 0;
  paused = false;
  busy = false;
  writer: Writer | null = null;
  listeners = new Set<() => void>();
  private lastAsk = new Map<string, number>();
  private asked: number[] = [];
  private nextCard = 1;
  private timer: NodeJS.Timeout | null = null;
  private lastVol = 0;
  readonly fork: Fork;

  constructor(fork: Fork) { this.fork = fork; }

  note(kind: string, data: Record<string, unknown> = {}) {
    this.notes.push({ at: this.fork.now(), kind, data });
    if (this.notes.length > 400) this.notes.splice(0, 100);
    this.changed();
  }

  changed() { for (const l of this.listeners) l(); }

  async start(intervalMs = 4000) {
    await this.refreshMarket();
    await this.refreshMoney();
    const loop = async () => {
      try { await this.tick(); } catch (error) { this.note('error', { message: (error as Error).message.slice(0, 160) }); }
      this.timer = setTimeout(loop, intervalMs);
    };
    this.timer = setTimeout(loop, 10);
  }

  stop() { if (this.timer) clearTimeout(this.timer); }

  async refreshMarket() {
    if (Date.now() - this.lastVol > 300_000) { this.vols = await readVols(); this.lastVol = Date.now(); }
    this.refs = await readReferences();
    this.market = await readMarkets(this.fork.client, this.settings.sizeUsdt, this.refs);
    this.changed();
  }

  async refreshMoney() {
    const { fork } = this;
    const [wallet, desk, purse, earned, openUsdt] = await Promise.all([
      balances(fork, fork.accounts.person.address), balances(fork, fork.desk), readPurse(fork.client, fork.desk, fork.accounts.person.address),
      this.read('feesEarned'), this.read('openUsdt'),
    ]);
    this.wallet = wallet;
    this.desk = desk;
    const today = Math.floor(fork.now() / 86400);
    this.purse = {
      balance: fromUsdt(purse.balance), spentToday: purse.day === today ? fromUsdt(purse.spentToday) : 0,
      maxFeePerDay: fromUsdt(purse.maxFeePerDay), maxFeePerHold: fromUsdt(purse.maxFeePerHold), maxHoldUsdt: fromUsdt(purse.maxHoldUsdt),
    };
    this.earned = fromUsdt(earned as bigint);
    this.openUsdt = fromUsdt(openUsdt as bigint);
    this.changed();
  }

  private async read(functionName: string, args: readonly unknown[] = []): Promise<unknown> {
    const { deskAbi } = await import('./abi.ts');
    return this.fork.client.readContract({ address: this.fork.desk, abi: deskAbi, functionName, args } as never);
  }

  row(asset: Asset): MarketRow | undefined { return this.market.find(r => r.asset === asset); }

  expectedMinutes(): number { return expectedDelay(this.fork.now() * 1000, this.settings.clock, this.answers); }

  /** One decision per market and direction, with its numbers, whether or not anything is done about it. */
  consider(asset: Asset, side: Side, sizeUsdt = this.settings.sizeUsdt): Decision {
    const row = this.row(asset);
    const edge = side === 'buy' ? row?.buyEdge : row?.sellEdge;
    const allowed = this.settings.assets.includes(asset) && (this.settings.sides === 'both' || this.settings.sides === side);
    return decide({
      asset, side, sizeUsdt, edgeBps: edge ?? -9999, minEdgeBps: this.settings.minEdgeBps, expectedMin: this.expectedMinutes(),
      maxWindowMin: this.settings.maxWindowMin, sigmaNow: this.vols[asset], allowed: allowed && edge !== null && edge !== undefined,
    });
  }

  async tick() {
    await this.refreshMarket();
    await this.watchHolds();
    const now = this.fork.now();
    const candidates: { asset: Asset; side: Side; d: Decision }[] = [];
    for (const asset of ASSETS) {
      for (const side of ['buy', 'sell'] as const) {
        const d = this.consider(asset, side);
        this.decisions[`${asset}:${side}`] = { ...d, at: now };
        if (d.choice !== 'skip') candidates.push({ asset, side, d });
      }
    }
    if (this.paused || this.busy) return;
    this.asked = this.asked.filter(t => t > now - 86400);
    candidates.sort((a, b) => value(b.d) - value(a.d));
    if (now - (this.asked[this.asked.length - 1] ?? -1e12) < BREATHER_S) return;
    for (const { asset, side, d } of candidates) {
      const key = `${asset}:${side}`;
      if (this.asked.length >= this.settings.questionsPerDay) break;
      if (now - (this.lastAsk.get(key) ?? -1e12) < COOLDOWN_S) continue;
      if (this.cards.some(c => c.asset === asset && (c.status === 'open' || c.status === 'asking'))) continue;
      if (d.choice === 'hold' && this.purse.spentToday + d.price!.feeUsdt > Math.min(this.settings.feeBudgetPerDay, this.purse.maxFeePerDay)) continue;
      await this.ask(asset, side, d);
      break;
    }
  }

  private buildCard(asset: Asset, side: Side, d: Decision, sizeUsdt: number): Card {
    const row = this.row(asset)!;
    const now = this.fork.now();
    const price = side === 'buy' ? row.buyPrice! : row.sellPrice!;
    const qty = sizeUsdt / price;
    const facts = {
      asset, side, sizeUsdt, poolPrice: round(price), exchangePrice: round(row.ref!.mid), exchanges: row.ref!.sources, edgeBps: round(d.edgeBps, 1),
      expectedAnswerMin: round(d.expectedMin, 0), windowMin: d.price?.windowMin ?? null, feePerHourBps: d.price ? round(d.price.ratePerHour, 2) : null,
      feeForExpectedAnswerBps: d.expectedFeeBps === null ? null : round(d.expectedFeeBps, 2), waitingCostBps: d.wait ? d.wait.mean : null,
      waitingWorst1in20Bps: d.wait ? d.wait.p95 : null, choice: d.choice, at: Math.floor(now),
    };
    return {
      id: this.nextCard++, holdId: null, asset, side, status: 'asking', sizeUsdt, pay: side === 'buy' ? sizeUsdt : qty, receive: side === 'buy' ? qty : sizeUsdt,
      payToken: side === 'buy' ? 'USDT' : asset, receiveToken: side === 'buy' ? asset : 'USDT', price, exchange: row.ref!.mid, edgeBps: d.edgeBps,
      fee: d.price?.feeUsdt ?? 0, minFee: d.price?.minFeeUsdt ?? 0, ratePerHour: d.price?.ratePerHour ?? 0, windowMin: d.price?.windowMin ?? 30,
      openedAt: now, expiry: now + (d.price?.windowMin ?? 30) * 60, decision: d, facts, reason: factsHash(facts),
    };
  }

  /** Puts a question in front of the person, with a hold behind it when the hold is worth its fee. */
  async ask(asset: Asset, side: Side, d: Decision, opts: { sizeUsdt?: number; byPerson?: boolean } = {}): Promise<Card | null> {
    const key = `${asset}:${side}`;
    this.busy = true;
    try {
      const card = this.buildCard(asset, side, d, opts.sizeUsdt ?? this.settings.sizeUsdt);
      if (this.writer && !opts.byPerson) {
        const text = await this.writer.write({ candidate: card, market: this.market, settings: this.settings }).catch(() => null);
        if (text && !text.ask) {
          this.lastAsk.set(key, this.fork.now());
          this.note('ai-skip', { asset, side, why: text.note });
          return null;
        }
        if (text) { card.headline = text.headline; card.note = text.note; }
      }
      if (d.choice === 'hold' || opts.byPerson) await this.openHold(card);
      this.lastAsk.set(key, this.fork.now());
      this.asked.push(this.fork.now());
      this.cards.push(card);
      this.note(card.holdId ? 'hold' : 'ask', { card: card.id, asset, side, edgeBps: round(d.edgeBps, 0) });
      await this.refreshMoney();
      return card;
    } finally {
      this.busy = false;
      this.changed();
    }
  }

  private async openHold(card: Card) {
    const { fork } = this;
    const m = MARKETS[card.asset];
    const amountIn = card.side === 'buy' ? usdt(card.sizeUsdt) : units(card.asset, card.pay);
    const expected = await quoteOut(fork.client, card.asset, card.side, amountIn);
    const p = priceHold(card.asset, card.side, card.sizeUsdt, card.windowMin, card.edgeBps, this.vols[card.asset]);
    const quote = {
      trader: fork.accounts.person.address, asset: m.token, buy: card.side === 'buy', amountIn, minOut: expected * 999n / 1000n,
      fee: usdt(p.feeUsdt), minFee: usdt(p.minFeeUsdt), window: card.windowMin * 60, deadline: Math.floor(fork.now()) + 90, salt: randomSalt(),
    };
    const signature = await fork.accounts.quoter.signTypedData(quoteTypedData(fork.desk, quote));
    card.openTx = await fork.send('agent', 'open', [quote, signature, card.reason]);
    card.holdId = Number(await this.read('holdCount'));
    const h = await readHold(fork.client, fork.desk, BigInt(card.holdId));
    card.pay = card.side === 'buy' ? fromUsdt(h.price) : fromUnits(card.asset, h.price);
    card.receive = card.side === 'buy' ? fromUnits(card.asset, h.held) : fromUsdt(h.held);
    card.price = card.side === 'buy' ? card.pay / card.receive : card.receive / card.pay;
    card.fee = fromUsdt(h.fee);
    card.minFee = fromUsdt(h.minFee);
    card.ratePerHour = p.ratePerHour;
    card.openedAt = h.openedAt;
    card.expiry = h.expiry;
    card.status = 'open';
    card.feeNow = card.minFee;
    await this.value(card);
  }

  feeNow(card: Card): number {
    if (card.holdId === null) return 0;
    const used = Math.min(1, Math.max(0, this.fork.now() - card.openedAt) / (card.expiry - card.openedAt));
    return Math.max(card.minFee, card.fee * used);
  }

  private async watchHolds() {
    const now = this.fork.now();
    for (const card of this.cards) {
      if (card.status === 'asking') {
        const row = this.row(card.asset);
        card.nowPrice = (card.side === 'buy' ? row?.buyPrice : row?.sellPrice) ?? undefined;
        if (now > card.expiry) { card.status = 'declined'; card.closedAt = now; this.note('question-expired', { card: card.id }); }
        continue;
      }
      if (card.status !== 'open' || card.holdId === null) continue;
      card.feeNow = this.feeNow(card);
      await this.value(card);
      if (now > card.expiry) {
        await this.close(card, 'letGo', true);
      } else if (card.expiry - now < 120 && this.settings.autoCashOut && (card.gainNow ?? 0) >= this.settings.minGainUsdt) {
        await this.cashOut(card).catch(() => undefined);
      }
    }
  }

  /** What the same order costs now, and what a cash-out would bring. */
  private async value(card: Card) {
    try {
      if (card.side === 'buy') {
        const now = fromUnits(card.asset, await quoteOut(this.fork.client, card.asset, 'buy', usdt(card.pay)));
        card.nowPrice = card.pay / now;
        card.gainNow = fromUsdt(await quoteOut(this.fork.client, card.asset, 'sell', units(card.asset, card.receive))) - card.pay;
      } else {
        const now = fromUsdt(await quoteOut(this.fork.client, card.asset, 'sell', units(card.asset, card.pay)));
        card.nowPrice = now / card.pay;
        // buying the asset back with all of the held USDT: the surplus asset, in USDT
        const back = fromUnits(card.asset, await quoteOut(this.fork.client, card.asset, 'buy', usdt(card.receive)));
        card.gainNow = (back - card.pay) * (card.receive / back);
      }
    } catch { /* keep the last figures */ }
  }

  /** The person's answer. "yes" needs the person's own signature, made here by the demo wallet. */
  async answer(cardId: number, answer: 'yes' | 'no'): Promise<Card> {
    const card = this.cards.find(c => c.id === cardId);
    if (!card || (card.status !== 'open' && card.status !== 'asking')) throw new Error('This question is closed');
    const minutes = (this.fork.now() - card.openedAt) / 60;
    this.busy = true;
    try {
      if (answer === 'no') {
        card.answerMin = minutes;
        this.answers.push(minutes);
        if (card.holdId === null) { card.status = 'declined'; card.closedAt = this.fork.now(); this.note('no', { card: card.id }); } else await this.close(card, 'letGo', false);
        return card;
      }
      if (card.holdId === null) { await this.openHold(card); card.openedAt = this.fork.now(); }
      await this.value(card);
      const request = await this.takeRequest(card);
      const signature = await this.fork.accounts.person.signTypedData(takeTypedData(request));
      const before = this.feeNow(card);
      card.closeTx = await this.fork.send('agent', 'takeWithSignature', [request.holdId, request.nonce, request.deadline, signature]);
      card.status = 'taken';
      card.closedAt = this.fork.now();
      card.answerMin = minutes;
      this.answers.push(minutes);
      card.feePaid = before;
      card.poolPriceThen = card.nowPrice;
      card.savedUsdt = card.nowPrice === undefined ? 0 : card.side === 'buy'
        ? (card.nowPrice - card.price) * card.receive : (card.price - card.nowPrice) * card.pay;
      this.note('yes', { card: card.id, saved: round(card.savedUsdt, 2), fee: round(card.feePaid, 3) });
      return card;
    } finally {
      this.busy = false;
      await this.refreshMoney();
    }
  }

  async takeRequest(card: Card) {
    const h = await readHold(this.fork.client, this.fork.desk, BigInt(card.holdId!));
    return {
      holdId: BigInt(card.holdId!), tokenIn: h.buy ? USDT : h.asset, price: h.price, tokenOut: h.buy ? h.asset : USDT, held: h.held, desk: this.fork.desk,
      nonce: BigInt(card.reason) ^ BigInt(Math.floor(Math.random() * 2 ** 40)), deadline: BigInt(Math.floor(this.fork.now()) + 600),
    };
  }

  async cashOut(card: Card) {
    await this.value(card);
    const before = this.feeNow(card);
    const balanceBefore = this.purse.balance;
    card.closeTx = await this.fork.send('agent', 'cashOut', [BigInt(card.holdId!), usdt(Math.max(0, (card.gainNow ?? 0) * 0.9))]);
    card.status = 'cashedOut';
    card.closedAt = this.fork.now();
    card.feePaid = before;
    await this.refreshMoney();
    card.gain = this.purse.balance - balanceBefore - (card.fee - before);
    this.note('cash-out', { card: card.id, gain: round(card.gain, 2) });
  }

  private async close(card: Card, status: 'letGo', expired: boolean) {
    const before = this.feeNow(card);
    card.closeTx = await this.fork.send('agent', 'letGo', [BigInt(card.holdId!)]);
    card.status = status;
    card.closedAt = this.fork.now();
    card.feePaid = expired ? card.fee : before;
    this.note(expired ? 'ran-out' : 'no', { card: card.id, fee: round(card.feePaid, 3) });
    await this.refreshMoney();
  }

  change(change: Record<string, unknown>) {
    this.settings = applySettings(this.settings, change);
    this.note('settings', { change: canonical(change) });
  }

  /** Positions and profit and loss in plain numbers. */
  summary() {
    const closed = this.cards.filter(c => c.closedAt !== undefined);
    const sum = (f: (c: Card) => number | undefined) => closed.reduce((a, c) => a + (f(c) ?? 0), 0);
    const fees = sum(c => c.feePaid);
    const saved = sum(c => c.status === 'taken' ? c.savedUsdt : 0);
    const gains = sum(c => c.gain);
    const positions = ASSETS.map(asset => {
      const taken = closed.filter(c => c.asset === asset && c.status === 'taken');
      const qty = taken.reduce((a, c) => a + (c.side === 'buy' ? c.receive : -c.pay), 0);
      const cash = taken.reduce((a, c) => a + (c.side === 'buy' ? -c.pay : c.receive), 0);
      const mark = this.refs[asset]?.mid ?? null;
      return { asset, qty, cash, mark, pnl: mark === null ? null : cash + qty * mark, walletQty: this.wallet[asset] ?? 0 };
    });
    return {
      questions: this.cards.length, yes: closed.filter(c => c.status === 'taken').length, no: closed.filter(c => c.status === 'letGo' || c.status === 'declined').length,
      cashedOut: closed.filter(c => c.status === 'cashedOut').length, fees, saved, gains, net: saved + gains - fees, positions,
    };
  }

  state() {
    return {
      now: this.fork.now(), startBlock: this.fork.startBlock, desk: this.fork.desk, person: this.fork.accounts.person.address,
      agent: this.fork.accounts.agent.address, quoter: this.fork.accounts.quoter.address, market: this.market, vols: this.vols, decisions: this.decisions,
      cards: this.cards, notes: this.notes.slice(-80), settings: this.settings, wallet: this.wallet, deskBalances: this.desk, purse: this.purse,
      earned: this.earned, openUsdt: this.openUsdt, expectedMin: this.expectedMinutes(), answers: this.answers.slice(-20), summary: this.summary(), paused: this.paused,
    };
  }
}

const value = (d: Decision): number => d.choice === 'hold' ? (d.wait?.weighted ?? 0) - (d.expectedFeeBps ?? 0) : -1e6 + d.edgeBps;
export const round = (x: number, digits = 6): number => Number(x.toFixed(digits));
