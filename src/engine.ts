// The loop: read markets, decide (hold, just ask, leave it), open holds with the asking purse, wait for the
// person, cash out or let go when nobody answers. The engine's key can only do what HoldDesk lets an agent do.
import { parseEventLogs } from 'viem';
import type { Hex } from 'viem';
import { deskAbi } from './abi.ts';
import type { Fork, Sent } from './fork.ts';
import { balances } from './fork.ts';
import { ASSETS, MARKETS, USDT, WINDOWS } from './config.ts';
import type { Asset, Side } from './config.ts';
import {
  canonical, factsHash, fromUnits, fromUsdt, quoteOut, quoteTypedData, randomSalt, readHold, readMarkets, readPurse, takeTypedData, units, usdt,
} from './chain.ts';
import type { MarketRow } from './chain.ts';
import { liveFeeds } from './feeds.ts';
import type { Feeds, Reference } from './feeds.ts';
import { decide, priceHold } from './pricing.ts';
import type { Decision, HoldPrice } from './pricing.ts';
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
  /** when the question was asked; a hold behind it may be opened later */
  askedAt: number;
  openedAt: number;
  expiry: number;
  /** from here on the agent takes a gain if there is no answer */
  answerBy: number;
  /** the person has the signature in front of them */
  signingUntil?: number;
  /** the person said no while the hold was ahead, and the gain could not be taken yet */
  leaving?: boolean;
  /** since when there has been nothing to take */
  flatSince?: number;
  /** what holding this price for the time of a signature would cost, for a question without a hold */
  yesFee?: number;
  yesFeeMax?: number;
  decision: Decision;
  facts: Record<string, unknown>;
  reason: Hex;
  headline?: string;
  note?: string;
  openTx?: Hex;
  openBlock?: number;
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

/** An order as HSKSwap would fill it now, next to exchange prices read now. */
export interface Priced {
  asset: Asset; side: Side; sizeUsdt: number; amountIn: bigint; expected: bigint; minOut: bigint;
  pay: number; receive: number; price: number; exchange: number; sources: number; edgeBps: number; hold: HoldPrice;
}

/** Why an order was not held, in words the person can read. */
export class Refused extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export interface Note { at: number; kind: string; data: Record<string, unknown> }

export interface Writer { write(input: { candidate: Card; market: MarketRow[]; settings: Settings; repeated: boolean }): Promise<{ ask: boolean; headline: string; note: string } | null> }

const COOLDOWN_S = 4 * 3600;      // the same market and direction
const BREATHER_S = 12 * 60;       // between any two questions
const RETRY_S = 10 * 60;          // the same market and direction, after the desk refused it
const NO_GAIN_USDT = 0.02;        // a "no" on a hold that is ahead by this much is cashed out, not dropped
const FLAT_S = 300;               // after a "no": how long the gain may be gone before the hold is let go
const LAST_MINUTE_S = 60;         // the contract's guard for the agent's cash-outs ends here
const LAST_CALL_S = 35;           // a pool that was pushed far down is sold into only now
const CLOSES: Record<string, string> = { takeWithSignature: 'Taken', cashOut: 'CashedOut', letGo: 'LetGo' };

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
  writer: Writer | null = null;
  listeners = new Set<() => void>();
  private lastAsk = new Map<string, number>();
  private lastRefused = new Map<string, number>();
  private asked: number[] = [];
  private nextCard = 1;
  private timer: NodeJS.Timeout | null = null;
  private lastVol = 0;
  private hands = new Map<number, Promise<unknown>>();
  private line: Promise<unknown> = Promise.resolve();
  private inLine = 0;
  private lastError = new Map<string, number>();
  readonly fork: Fork;
  readonly feeds: Feeds;

  constructor(fork: Fork, feeds: Feeds = liveFeeds) { this.fork = fork; this.feeds = feeds; }

  note(kind: string, data: Record<string, unknown> = {}) {
    this.notes.push({ at: this.fork.now(), kind, data });
    if (this.notes.length > 400) this.notes.splice(0, 100);
    this.changed();
  }

  /** A problem that repeats is written down once in five minutes, not every few seconds. */
  private problem(error: unknown, data: Record<string, unknown> = {}) {
    const message = (error as Error).message.split('\n')[0].slice(0, 160);
    const key = canonical({ ...data, message });
    if (Date.now() - (this.lastError.get(key) ?? 0) < 300_000) return;
    this.lastError.set(key, Date.now());
    this.note('error', { ...data, message });
  }

  changed() { for (const l of this.listeners) l(); }

  /** Somebody is opening a hold right now. */
  get busy(): boolean { return this.inLine > 0; }

  /** Holds are opened one after the other, so that two never spend the same budget. */
  private async opening<T>(work: () => Promise<T>): Promise<T> {
    this.inLine++;
    const run = this.line.catch(() => undefined).then(work);
    this.line = run;
    try { return await run; } finally { this.inLine--; this.changed(); }
  }

  async start(intervalMs = 4000) {
    await this.refreshMarket();
    await this.refreshMoney();
    const loop = async () => {
      try { await this.tick(); } catch (error) { this.problem(error); }
      this.timer = setTimeout(loop, intervalMs);
    };
    this.timer = setTimeout(loop, 10);
  }

  stop() { if (this.timer) clearTimeout(this.timer); }

  async refreshMarket() {
    if (Date.now() - this.lastVol > 300_000) { this.vols = await this.feeds.vols(); this.lastVol = Date.now(); }
    this.refs = await this.feeds.references();
    this.market = await readMarkets(this.fork.client, this.settings.sizeUsdt, this.refs);
    this.decideAll();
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
    return this.fork.client.readContract({ address: this.fork.desk, abi: deskAbi, functionName, args } as never);
  }

  row(asset: Asset): MarketRow | undefined { return this.market.find(r => r.asset === asset); }

  expectedMinutes(): number { return expectedDelay(this.fork.now() * 1000, this.settings.clock, this.answers); }

  allowed(asset: Asset, side: Side): boolean {
    return this.settings.assets.includes(asset) && (this.settings.sides === 'both' || this.settings.sides === side);
  }

  /** What the agent may still spend on asking today: the person's setting or the contract's limit, whichever is lower. */
  budgetLeft(): number { return Math.min(this.settings.feeBudgetPerDay, this.purse.maxFeePerDay) - this.purse.spentToday; }

  /** One decision per market and direction, with its numbers, whether or not anything is done about it. */
  consider(asset: Asset, side: Side, sizeUsdt = this.settings.sizeUsdt, edgeBps?: number): Decision {
    const row = this.row(asset);
    const edge = edgeBps ?? (side === 'buy' ? row?.buyEdge : row?.sellEdge);
    return decide({
      asset, side, sizeUsdt, edgeBps: edge ?? -9999, minEdgeBps: this.settings.minEdgeBps, expectedMin: this.expectedMinutes(),
      maxWindowMin: this.settings.maxWindowMin, sigmaNow: this.vols[asset], allowed: this.allowed(asset, side) && edge !== null && edge !== undefined,
    });
  }

  /** A decision for every market and direction, as fresh as the prices next to it. */
  private decideAll() {
    const candidates: { asset: Asset; side: Side; d: Decision }[] = [];
    for (const asset of ASSETS) {
      for (const side of ['buy', 'sell'] as const) {
        const d = this.consider(asset, side);
        this.decisions[`${asset}:${side}`] = { ...d, at: this.fork.now() };
        if (d.choice !== 'skip') candidates.push({ asset, side, d });
      }
    }
    return candidates;
  }

  async tick() {
    await this.refreshMarket();
    await this.watchHolds();
    const now = this.fork.now();
    const candidates = this.decideAll();
    if (this.busy) return;
    await this.opening(() => this.adopt()).catch(error => this.problem(error));
    if (this.paused || this.busy) return;
    this.asked = this.asked.filter(t => t > now - 86400);
    candidates.sort((a, b) => value(b.d) - value(a.d));
    if (now - (this.asked[this.asked.length - 1] ?? -1e12) < BREATHER_S) return;
    for (const { asset, side, d } of candidates) {
      const key = `${asset}:${side}`;
      if (this.asked.length >= this.settings.questionsPerDay) break;
      if (now - (this.lastAsk.get(key) ?? -1e12) < COOLDOWN_S || now - (this.lastRefused.get(key) ?? -1e12) < RETRY_S) continue;
      if (this.cards.some(c => c.asset === asset && (c.status === 'open' || c.status === 'asking'))) continue;
      try {
        await this.ask(asset, side, d);
        break;
      } catch (error) {
        // on to the next market; this one is tried again in a while
        this.note('refused', { asset, side, why: (error as Error).message.slice(0, 160) });
      }
    }
  }

  private async freshReference(asset: Asset): Promise<Reference> {
    const ref = this.refs[asset];
    if (!ref || Date.now() - ref.at > 500) this.refs = await this.feeds.references();
    const now = this.refs[asset];
    if (!now) throw new Refused('no-reference', 'Fewer than two exchanges quote this market right now.');
    return now;
  }

  /** Prices an order of the real size at this moment. An order worse than the exchanges is refused: it is not worth
   * holding, and whoever dropped it would leave the desk with the difference. */
  async price(asset: Asset, side: Side, sizeUsdt: number, windowMin: number): Promise<Priced> {
    const { client } = this.fork;
    const ref = await this.freshReference(asset);
    let amountIn = usdt(sizeUsdt);
    if (side === 'sell') {
      // as many tokens as bring about sizeUsdt
      const probe = units(asset, sizeUsdt / ref.mid);
      amountIn = units(asset, sizeUsdt / (fromUsdt(await quoteOut(client, asset, 'sell', probe)) / fromUnits(asset, probe)));
    }
    const expected = await quoteOut(client, asset, side, amountIn);
    const pay = side === 'buy' ? fromUsdt(amountIn) : fromUnits(asset, amountIn);
    const receive = side === 'buy' ? fromUnits(asset, expected) : fromUsdt(expected);
    const price = side === 'buy' ? pay / receive : receive / pay;
    const edgeBps = (side === 'buy' ? ref.mid / price - 1 : price / ref.mid - 1) * 1e4;
    if (edgeBps < 0) {
      throw new Refused('worse', `On HSKSwap this order is ${(-edgeBps / 100).toFixed(2)}% worse than the exchanges, costs included. The desk only holds orders that are at least as good.`);
    }
    // at most 0.1% worse than this quote, and never worse than the exchanges
    const near = expected * 999n / 1000n;
    const even = side === 'buy' ? units(asset, pay / ref.mid) : usdt(pay * ref.mid);
    return {
      asset, side, sizeUsdt, amountIn, expected, minOut: near > even ? near : even, pay, receive, price, exchange: ref.mid, sources: ref.sources, edgeBps,
      hold: priceHold(asset, side, side === 'buy' ? pay : receive, windowMin, edgeBps, this.vols[asset]),
    };
  }

  private buildCard(d: Decision, p: Priced): Card {
    const now = this.fork.now();
    const { asset, side } = p;
    const card: Card = {
      id: 0, holdId: null, asset, side, status: 'asking', sizeUsdt: p.sizeUsdt, pay: p.pay, receive: p.receive,
      payToken: side === 'buy' ? 'USDT' : asset, receiveToken: side === 'buy' ? asset : 'USDT', price: p.price, exchange: p.exchange, edgeBps: p.edgeBps,
      fee: p.hold.feeUsdt, minFee: p.hold.minFeeUsdt, ratePerHour: p.hold.ratePerHour, windowMin: p.hold.windowMin,
      askedAt: now, openedAt: now, expiry: now + p.hold.windowMin * 60, answerBy: now + p.hold.windowMin * 60, decision: d, facts: {}, reason: '0x',
    };
    this.fill(card, d, p);
    return card;
  }

  /** Puts a card on the page. */
  private place(card: Card) {
    if (this.cards.includes(card)) return;
    card.id = this.nextCard++;
    this.cards.push(card);
  }

  /** Writes an order's numbers on a card, with the facts whose hash goes on chain. */
  private fill(card: Card, d: Decision, p: Priced) {
    Object.assign(card, { price: p.price, pay: p.pay, receive: p.receive, exchange: p.exchange, edgeBps: p.edgeBps, decision: d });
    const yes = priceHold(p.asset, p.side, p.side === 'buy' ? p.pay : p.receive, WINDOWS[0], p.edgeBps, this.vols[p.asset]);
    card.yesFee = yes.minFeeUsdt;
    card.yesFeeMax = yes.feeUsdt;
    card.facts = {
      asset: p.asset, side: p.side, sizeUsdt: p.sizeUsdt, poolPrice: round(p.price), exchangePrice: round(p.exchange), exchanges: p.sources,
      edgeBps: round(p.edgeBps, 1), expectedAnswerMin: round(d.expectedMin, 0), windowMin: p.hold.windowMin, feePerHourBps: round(p.hold.ratePerHour, 2),
      feeForExpectedAnswerBps: d.expectedFeeBps === null ? null : round(d.expectedFeeBps, 2), waitingCostBps: d.wait ? d.wait.mean : null,
      waitingWorst1in20Bps: d.wait ? d.wait.p95 : null, choice: d.choice, at: Math.floor(this.fork.now()),
    };
    card.reason = factsHash(card.facts);
  }

  private async signedQuote(p: Priced) {
    const { fork } = this;
    const quote = {
      trader: fork.accounts.person.address, asset: MARKETS[p.asset].token, buy: p.side === 'buy', amountIn: p.amountIn, minOut: p.minOut,
      fee: usdt(p.hold.feeUsdt), minFee: usdt(p.hold.minFeeUsdt), window: p.hold.windowMin * 60, deadline: Math.floor(fork.now()) + 90, salt: randomSalt(),
    };
    return [quote, await fork.accounts.quoter.signTypedData(quoteTypedData(fork.desk, quote))] as const;
  }

  /** Everything that can stop a hold, before a model is paid to write about it or a person is asked. */
  private async check(p: Priced) {
    if (p.hold.feeUsdt > this.purse.maxFeePerHold) {
      throw new Refused('fee-limit', `Holding it would cost up to ${p.hold.feeUsdt.toFixed(2)} USDT, above your limit of ${this.purse.maxFeePerHold.toFixed(2)} a question.`);
    }
    const left = Math.max(0, this.budgetLeft());
    if (p.hold.feeUsdt > left) throw new Refused('budget', `Holding it would cost up to ${p.hold.feeUsdt.toFixed(2)} USDT, and ${left.toFixed(2)} of today's budget is left.`);
    const [quote, signature] = await this.signedQuote(p);
    const problem = await this.fork.tryCall('agent', 'open', [quote, signature, factsHash({})]);
    if (problem) throw new Refused('desk', SAYS[problem] ?? `The desk refuses it: ${problem}.`);
  }

  /** Holds of the person that are on no card: opened with their own wallet, or while an answer of the node got lost. */
  private async adopt() {
    const { fork } = this;
    const trader = fork.accounts.person.address;
    const known = this.cards.filter(c => c.status === 'open').length;
    if (Number(await this.read('openHoldsOf', [trader])) <= known) return;
    const logs = await fork.client.getContractEvents({ address: fork.desk, abi: deskAbi, eventName: 'Opened', args: { trader }, fromBlock: BigInt(fork.startBlock) } as never) as any[];
    for (const log of logs) {
      const id = Number(log.args.id);
      if (this.cards.some(c => c.holdId === id)) continue;
      const h = await readHold(fork.client, fork.desk, BigInt(id));
      const asset = ASSETS.find(a => MARKETS[a].token.toLowerCase() === h.asset.toLowerCase());
      if (h.status !== 'open' || !asset) continue;
      const side: Side = h.buy ? 'buy' : 'sell';
      const pay = h.buy ? fromUsdt(h.price) : fromUnits(asset, h.price);
      const receive = h.buy ? fromUnits(asset, h.held) : fromUsdt(h.held);
      const price = h.buy ? pay / receive : receive / pay;
      const chain = {
        holdId: id, status: 'open' as const, pay, receive, price, fee: fromUsdt(h.fee), minFee: fromUsdt(h.minFee), windowMin: Math.round((h.expiry - h.openedAt) / 60),
        openedAt: h.openedAt, expiry: h.expiry, answerBy: answerBy(h.openedAt, h.expiry), openTx: log.transactionHash as Hex, openBlock: Number(log.blockNumber),
      };
      // a yes to a plain question whose answer got lost: the hold belongs to that card
      const asked = this.cards.find(c => c.status === 'asking' && c.holdId === null && c.asset === asset && c.side === side && Math.abs(c.pay / pay - 1) < 1e-6);
      if (asked && !this.hands.has(asked.id)) {
        Object.assign(asked, chain);
        this.note('adopted', { card: asked.id, asset, side });
        continue;
      }
      const mid = this.refs[asset]?.mid ?? price;
      const edgeBps = (h.buy ? mid / price - 1 : price / mid - 1) * 1e4;
      const card: Card = {
        ...chain, id: 0, asset, side, sizeUsdt: fromUsdt(h.usdtSize), payToken: h.buy ? 'USDT' : asset, receiveToken: h.buy ? asset : 'USDT',
        exchange: mid, edgeBps, ratePerHour: 0, askedAt: h.openedAt,
        decision: { choice: 'hold', why: 'worth-it', edgeBps, expectedMin: this.expectedMinutes(), price: null, expectedFeeBps: null, wait: null },
        facts: {}, reason: log.args.reason,
      };
      this.place(card);
      this.note('adopted', { card: card.id, asset, side });
    }
  }

  /** True when the person's last two answers were both "no" to this market and direction. */
  private repeated(asset: Asset, side: Side): boolean {
    const last = this.cards.filter(c => c.answerMin !== undefined && c.closedAt !== undefined).sort((a, b) => a.closedAt! - b.closedAt!).slice(-2);
    return last.length === 2 && last.every(c => c.asset === asset && c.side === side && c.status !== 'taken');
  }

  /** Puts a question in front of the person, with a hold behind it when the hold is worth its fee. */
  async ask(asset: Asset, side: Side, decision: Decision, opts: { sizeUsdt?: number; windowMin?: number; byPerson?: boolean } = {}): Promise<Card | null> {
    const key = `${asset}:${side}`;
    return this.opening(async () => {
      try {
        await this.refreshMoney();
        const sizeUsdt = opts.sizeUsdt ?? this.settings.sizeUsdt;
        let d = decision;
        let p = await this.price(asset, side, sizeUsdt, opts.windowMin ?? d.price?.windowMin ?? WINDOWS[0]);
        // the decision again, on the price of this moment
        const again = () => {
          if (opts.byPerson) return;
          d = this.consider(asset, side, p.sizeUsdt, p.edgeBps);
          if (d.choice === 'skip') throw new Refused('gone', 'The advantage was gone when the order was priced.');
        };
        again();
        const withHold = () => opts.byPerson || d.choice === 'hold';
        if (withHold()) await this.check(p);
        const card = this.buildCard(d, p);
        if (this.writer && !opts.byPerson) {
          const text = await this.writer.write({ candidate: card, market: this.market, settings: this.settings, repeated: this.repeated(asset, side) }).catch(() => null);
          if (text && !text.ask) {
            this.lastAsk.set(key, this.fork.now());
            this.note('ai-skip', { asset, side, why: text.note });
            return null;
          }
          // writing takes seconds: everything once more on the price of now
          const before = p.edgeBps;
          p = await this.price(asset, side, sizeUsdt, p.hold.windowMin);
          again();
          if (withHold()) await this.check(p);
          this.fill(card, d, p);
          if (text && Math.abs(p.edgeBps - before) <= 5) { card.headline = text.headline; card.note = text.note; }
        }
        if (withHold()) await this.openHold(card, p); else this.place(card);
        this.lastAsk.set(key, this.fork.now());
        if (!opts.byPerson) this.asked.push(this.fork.now());
        this.note(card.holdId ? 'hold' : 'ask', { card: card.id, asset, side, edgeBps: round(card.edgeBps, 0) });
        await this.refreshMoney().catch(() => undefined);
        return card;
      } catch (error) {
        if (!opts.byPerson) this.lastRefused.set(key, this.fork.now());
        throw error;
      }
    });
  }

  private async openHold(card: Card, p: Priced) {
    const [quote, signature] = await this.signedQuote(p);
    const sent = await this.fork.send('agent', 'open', [quote, signature, card.reason]);
    // from here on the hold exists: everything the card needs comes from its own event, before anything else can fail
    const o = this.eventIn(sent.logs, 'Opened');
    card.openTx = sent.hash;
    card.openBlock = sent.block;
    card.holdId = Number(o.id);
    card.pay = card.side === 'buy' ? fromUsdt(o.price) : fromUnits(card.asset, o.price);
    card.receive = card.side === 'buy' ? fromUnits(card.asset, o.held) : fromUsdt(o.held);
    card.price = card.side === 'buy' ? card.pay / card.receive : card.receive / card.pay;
    card.fee = fromUsdt(o.fee);
    card.minFee = p.hold.minFeeUsdt;
    card.ratePerHour = p.hold.ratePerHour;
    card.windowMin = p.hold.windowMin;
    card.expiry = Number(o.expiry);
    card.openedAt = card.expiry - p.hold.windowMin * 60;
    card.answerBy = answerBy(card.openedAt, card.expiry);
    card.status = 'open';
    card.feeNow = card.minFee;
    this.place(card);
    await this.value(card);
  }

  private eventIn(logs: readonly unknown[], eventName: string): any {
    const found = (parseEventLogs({ abi: deskAbi, logs: logs as never, eventName } as never) as any[]).find(e => e.address.toLowerCase() === this.fork.desk.toLowerCase());
    if (!found) throw new Error(`no ${eventName} event`);
    return found.args;
  }

  feeNow(card: Card): number {
    if (card.holdId === null) return 0;
    const used = Math.min(1, Math.max(0, this.fork.now() - card.openedAt) / (card.expiry - card.openedAt));
    return Math.max(card.minFee, card.fee * used);
  }

  /** One hand on a card at a time: a second click waits, then finds the card as the first one left it. */
  private async withCard<T>(id: number, work: (card: Card) => Promise<T>): Promise<T> {
    const before = this.hands.get(id) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(() => {
      const card = this.cards.find(c => c.id === id);
      if (!card || (card.status !== 'open' && card.status !== 'asking')) throw new Error('This question is closed');
      return work(card);
    });
    this.hands.set(id, run);
    try {
      return await run;
    } finally {
      if (this.hands.get(id) === run) this.hands.delete(id);
      await this.refreshMoney().catch(() => undefined);
    }
  }

  private async watchHolds() {
    for (const card of this.cards) {
      if (card.status !== 'open' && card.status !== 'asking') continue;
      // a problem with one card must not stop the others
      try { await this.watch(card); } catch (error) { this.problem(error, { card: card.id }); }
    }
  }

  private async watch(card: Card) {
    const now = this.fork.now();
    if (card.holdId === null) {
      const row = this.row(card.asset);
      card.nowPrice = (card.side === 'buy' ? row?.buyPrice : row?.sellPrice) ?? undefined;
      if (now > card.expiry && !this.hands.has(card.id)) { card.status = 'declined'; card.closedAt = now; this.note('question-expired', { card: card.id }); }
      return;
    }
    const h = await readHold(this.fork.client, this.fork.desk, BigInt(card.holdId));
    if (this.hands.has(card.id)) return;
    if (h.status !== 'open') {
      // closed by somebody else: the person's own wallet, or anybody after it ran out
      await this.withCard(card.id, c => this.settleFromChain(c));
      return;
    }
    card.feeNow = this.feeNow(card);
    await this.value(card);
    if (this.hands.has(card.id)) return;
    const gain = card.gainNow ?? 0;
    // the person is looking at the signature: their yes comes first, until the very end
    const reading = now < (card.signingUntil ?? 0) && card.expiry - now > 30;
    if (now > card.expiry) {
      await this.withCard(card.id, async c => { await this.closeWith(c, 'letGo', [BigInt(c.holdId!)]); this.note('ran-out', { card: c.id, fee: round(c.feePaid!, 3) }); });
    } else if (card.leaving) {
      // the person said no: the gain if there is one, and no more minutes once it has been gone for a while
      const has = await this.gainOnChain(card);
      if (has !== 'none') card.flatSince = undefined;
      else card.flatSince ??= now;
      if (has === 'some') await this.withCard(card.id, c => this.cashOutNow(c));
      else if (has === 'none' && (now - card.flatSince! >= FLAT_S || now >= card.answerBy)) await this.withCard(card.id, c => this.letGo(c));
    } else if (now >= card.answerBy && !reading && this.settings.autoCashOut && gain >= this.settings.minGainUsdt && this.worthSelling(card, now)) {
      await this.withCard(card.id, c => this.cashOutNow(c));
    }
  }

  /** In the last minute the contract lets the agent sell at any price. If the pool is far from the exchanges somebody
   * may be pushing it, so that is done only when the hold is about to run out. */
  private worthSelling(card: Card, now: number): boolean {
    const left = card.expiry - now;
    if (left > LAST_MINUTE_S || left <= LAST_CALL_S) return true;
    const mid = this.refs[card.asset]?.mid;
    const row = this.row(card.asset);
    if (!mid || !row?.poolMid) return true;
    const worse = card.side === 'buy' ? 1 - row.poolMid / mid : row.poolMid / mid - 1;
    return worse < 0.03;
  }

  /** What the contract itself says about a cash-out now: a failed read is not "no gain". */
  private async gainOnChain(card: Card): Promise<'some' | 'none' | 'unknown'> {
    const problem = await this.fork.tryCall('agent', 'cashOut', [BigInt(card.holdId!), usdt(NO_GAIN_USDT)]);
    return problem === null ? 'some' : problem === 'NoGain' || problem === 'TooExpensive' ? 'none' : 'unknown';
  }

  private async letGo(card: Card) {
    await this.closeWith(card, 'letGo', [BigInt(card.holdId!)]);
    this.note('no', { card: card.id, fee: round(card.feePaid!, 3) });
  }

  /** The signature is on the person's screen for two minutes. */
  signing(card: Card) { card.signingUntil = this.fork.now() + 120; }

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

  /** The person said yes to a question without a hold: hold the price first, not worse than the one on their screen,
   * so that they sign exact amounts. */
  async secure(cardId: number): Promise<Card> {
    return this.withCard(cardId, card => this.opening(async () => {
      if (card.holdId !== null) return card;
      await this.refreshMoney();
      const p = await this.price(card.asset, card.side, card.sizeUsdt, WINDOWS[0]);
      const worse = card.side === 'buy' ? p.price > card.price * 1.0005 : p.price < card.price * 0.9995;
      this.fill(card, card.decision, p);
      if (worse) {
        // the words belonged to the old price
        delete card.headline;
        delete card.note;
        this.changed();
        throw new Refused('moved', 'The price has moved since the question. The card shows the new one: look again before you say yes.');
      }
      await this.check(p);
      await this.openHold(card, p);
      this.note('hold', { card: card.id, asset: card.asset, side: card.side, edgeBps: round(p.edgeBps, 0) });
      return card;
    }));
  }

  /** The person's answer. "yes" needs the person's own signature, made here by the demo wallet. */
  async answer(cardId: number, answer: 'yes' | 'no'): Promise<Card> {
    return this.withCard(cardId, async card => {
      const minutes = (this.fork.now() - card.askedAt) / 60;
      if (answer === 'no') {
        if (card.holdId === null) {
          card.status = 'declined';
          card.closedAt = this.fork.now();
          card.answerMin = minutes;
          this.note('no', { card: card.id });
        } else {
          await this.value(card);
          card.answerMin = minutes;
          // "no" means the tokens are not wanted; what the hold has gained is still the person's. It is never dropped
          // while it is ahead: if the gain cannot be taken now, the hold stays open and the agent keeps trying.
          const has = await this.gainOnChain(card);
          if (has === 'none') await this.letGo(card);
          else if (has !== 'some' || !await this.cashOutNow(card).then(() => true, () => false)) {
            card.leaving = true;
            this.note('no-wait', { card: card.id });
          }
        }
        this.answers.push(minutes);
        return card;
      }
      if (card.leaving) throw new Error('You said no to this one; the agent is taking its gain');
      if (card.holdId === null) throw new Error('Open the hold first');
      await this.value(card);
      const request = await this.takeRequest(card);
      const signature = await this.fork.accounts.person.signTypedData(takeTypedData(request));
      await this.closeWith(card, 'takeWithSignature', [request.holdId, request.nonce, request.deadline, signature]);
      card.answerMin = minutes;
      this.answers.push(minutes);
      this.note('yes', { card: card.id, saved: round(card.savedUsdt!, 2), fee: round(card.feePaid!, 3) });
      return card;
    });
  }

  async takeRequest(card: Card) {
    const h = await readHold(this.fork.client, this.fork.desk, BigInt(card.holdId!));
    return {
      holdId: BigInt(card.holdId!), tokenIn: h.buy ? USDT : h.asset, price: h.price, tokenOut: h.buy ? h.asset : USDT, held: h.held, desk: this.fork.desk,
      nonce: BigInt(card.reason) ^ BigInt(Math.floor(Math.random() * 2 ** 40)), deadline: BigInt(Math.floor(this.fork.now()) + 120),
    };
  }

  /** The person (or their agent, when the hold is about to run out) takes the gain instead of the tokens. */
  async cashOut(cardId: number): Promise<Card> {
    return this.withCard(cardId, async card => { await this.cashOutNow(card); return card; });
  }

  private async cashOutNow(card: Card) {
    await this.value(card);
    await this.closeWith(card, 'cashOut', [BigInt(card.holdId!), usdt(Math.max(NO_GAIN_USDT, (card.gainNow ?? 0) * 0.9))]);
    this.note(card.answerMin === undefined ? 'cash-out' : 'no-cash', { card: card.id, gain: round(card.gain!, 2) });
  }

  private async closeWith(card: Card, functionName: string, args: readonly unknown[]) {
    const sent: Sent = await this.fork.send('agent', functionName, args);
    this.book(card, CLOSES[functionName], this.eventIn(sent.logs, CLOSES[functionName]), sent.hash);
  }

  /** Books what the contract's own event says, whoever caused it. */
  private book(card: Card, eventName: string, args: any, tx: Hex) {
    card.closeTx = tx;
    card.closedAt = this.fork.now();
    card.feePaid = fromUsdt(args.feePaid);
    if (eventName === 'Taken') {
      card.status = 'taken';
      card.poolPriceThen = card.nowPrice;
      card.savedUsdt = card.nowPrice === undefined ? 0 : card.side === 'buy'
        ? (card.nowPrice - card.price) * card.receive : (card.price - card.nowPrice) * card.pay;
    } else if (eventName === 'CashedOut') {
      card.status = 'cashedOut';
      card.gain = fromUsdt(args.gain);
    } else {
      card.status = 'letGo';
    }
  }

  private async settleFromChain(card: Card) {
    const logs = await this.fork.client.getContractEvents({ address: this.fork.desk, abi: deskAbi, fromBlock: BigInt(card.openBlock ?? 0) } as never) as any[];
    const end = logs.find(l => Object.values(CLOSES).includes(l.eventName) && l.args.id === BigInt(card.holdId!));
    if (!end) return;
    this.book(card, end.eventName, end.args, end.transactionHash);
    this.note('closed-outside', { card: card.id, status: card.status });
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
      questions: this.cards.length, yes: closed.filter(c => c.status === 'taken').length,
      no: closed.filter(c => c.status === 'declined' || (c.answerMin !== undefined && c.status !== 'taken')).length,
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

/** The contract's refusals in words. */
const SAYS: Record<string, string> = {
  TwapDeviation: 'The pool is too far from its 7-minute average right now. It can be held once the average has caught up.',
  PriceMoved: 'The price moved while the order was being prepared.',
  NotEnoughInventory: 'The desk does not have enough of this token.',
  HoldTooLarge: 'The order is larger than the desk holds at once.',
  DeskFull: 'The desk has no room for more holds right now.',
  DailyVolume: 'The desk has held as much as it does in a day.',
  TooManyHolds: 'You already have as many holds open as the desk allows.',
  PurseTooSmall: 'There is not enough left in the asking purse.',
  AgentLimit: 'It is above the limits you gave the agent.',
  MarketClosed: 'The desk does not trade this market now.',
  OpeningPaused: 'The desk is not opening holds now.',
};

/** When the agent takes a gain nobody answered for: some minutes before the end, at a moment only the agent knows, so that
 * nobody can wait for it and push the pool. */
const answerBy = (openedAt: number, expiry: number): number => expiry - 150 - (expiry - openedAt) * (0.02 + 0.06 * Math.random());

const value = (d: Decision): number => d.choice === 'hold' ? (d.wait?.weighted ?? 0) - (d.expectedFeeBps ?? 0) : -1e6 + d.edgeBps;
export const round = (x: number, digits = 6): number => Number(x.toFixed(digits));
