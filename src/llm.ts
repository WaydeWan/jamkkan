// The language model. It reads numbers through tools, writes the question, talks with the person. It has no tool
// that says yes, moves money or changes a setting: yes is the person's signature, settings are a card to apply.
import { readFileSync } from 'node:fs';
import { ASSETS, WINDOWS } from './config.ts';
import type { Asset, Side } from './config.ts';
import type { Card, Engine, Writer } from './engine.ts';
import { round } from './engine.ts';
import { stats } from './pricing.ts';
import { applySettings } from './settings.ts';

export type Lang = 'en' | 'ko' | 'zh';
const LANGUAGE: Record<Lang, string> = { en: 'English', ko: 'Korean (polite 해요 style)', zh: 'Simplified Chinese' };

const BUTTONS: Record<Lang, string> = { en: '"Yes, sign", "No", "Apply"', ko: '"예, 서명", "아니오", "적용"', zh: '“同意，签名”、“不要”、“应用”' };

export interface LlmConfig { key: string; model: string; url: string }

/** OPENAI_API_KEY from the environment, or from the file named by JAMKKAN_ENV (never printed, never sent to the page). */
export function loadLlm(env = process.env): LlmConfig | null {
  let key = env.OPENAI_API_KEY?.trim();
  let model = env.OPENAI_MODEL?.trim();
  const file = env.JAMKKAN_ENV;
  if (file) {
    try {
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = /^(?:export\s+)?(OPENAI_API_KEY|OPENAI_MODEL)\s*=\s*"?([^"#]+)"?/.exec(line.trim());
        if (m?.[1] === 'OPENAI_API_KEY') key = m[2].trim();
        if (m?.[1] === 'OPENAI_MODEL') model = m[2].trim();
      }
    } catch { /* no file: built-in rules */ }
  }
  return key ? { key, model: model || 'gpt-5.4-mini', url: 'https://api.openai.com/v1/chat/completions' } : null;
}

async function complete(cfg: LlmConfig, body: Record<string, unknown>, timeoutMs: number): Promise<any> {
  const r = await fetch(cfg.url, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({ model: cfg.model, store: false, ...body }), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`language model: HTTP ${r.status}`);
  return (await r.json() as any).choices[0].message;
}

// ------------------------------------------------------------------ writing the question

export function cardWriter(cfg: LlmConfig, lang: () => Lang): Writer {
  return {
    async write({ candidate: c, market, settings, repeated }) {
      const row = market.find(r => r.asset === c.asset);
      const d = c.decision;
      const show = (x: number) => x.toLocaleString('en-US', c.asset === 'WHSK' ? { minimumFractionDigits: 5, maximumFractionDigits: 5 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' USDT';
      const percent = (bps: number) => `${round(bps / 100, 2).toFixed(2)}%`;
      const message = await complete(cfg, {
        messages: [
          { role: 'system', content: 'You are the trading agent Jamkkan on HSKSwap (HSK Chain). A rule found an order that is better than the exchanges, all costs included, and you put it to the person. '
            + 'veto: normally "none". Use "exchanges-disagree" only when exchangesDisagree is above 0.40%, "thin-reference" only when exchangesCompared is below 2, "repeat" only when lastTwoAnswersWereNoToThis is true. '
            + `Write in ${LANGUAGE[lang()]}. headline: at most 48 characters, what is offered (for example "Buy WETH 1.06% under the exchanges"). note: two short sentences for somebody who does not trade. First the price on HSKSwap and on the exchanges. Then why it is held or not, like "You usually answer in about 30 minutes; waiting that long has cost 0.11% here on average, holding it that long costs 0.05%." Both percentages are for the usual answer time. `
            + 'Use only the numbers given and keep their units. Prices with thousands separators. No advice, no hype, no promises, no emoji.' },
          { role: 'user', content: JSON.stringify({
            what: `${c.side} ${c.asset}`, order: `${c.sizeUsdt} USDT`, priceOnHskswap: show(c.price), priceOnExchanges: show(c.exchange),
            betterThanExchanges: percent(c.edgeBps), exchangesCompared: row?.ref?.sources ?? 0, exchangesDisagree: percent(row?.ref?.spreadBps ?? 0),
            priceIsHeld: d.choice === 'hold', answerUsuallyTakes: `${Math.round(d.expectedMin)} minutes`,
            waitingThatLongCostOnAverage: d.wait ? percent(d.wait.mean) : null, holdingThatLongCosts: d.expectedFeeBps === null ? null : percent(d.expectedFeeBps),
            lastTwoAnswersWereNoToThis: repeated, questionsPerDay: settings.questionsPerDay }) },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'question', strict: true, schema: {
          type: 'object', additionalProperties: false, required: ['veto', 'headline', 'note'],
          properties: { veto: { type: 'string', enum: ['none', 'exchanges-disagree', 'thin-reference', 'repeat'] }, headline: { type: 'string' }, note: { type: 'string' } },
        } } },
      }, 12_000);
      const out = JSON.parse(message.content) as { veto: string; headline: string; note: string };
      // a veto must be true in the numbers, otherwise it does not count
      const real = (out.veto === 'exchanges-disagree' && (row?.ref?.spreadBps ?? 0) > 40) || (out.veto === 'thin-reference' && (row?.ref?.sources ?? 0) < 2) || (out.veto === 'repeat' && repeated);
      return { ask: !real, headline: out.headline.slice(0, 90), note: (real ? out.veto + ': ' : '') + out.note.slice(0, 320) };
    },
  };
}

// ------------------------------------------------------------------ talking

const TOOLS = [
  { name: 'get_status', description: 'Market, holds, purse, settings, positions, profit and loss, the agent\'s latest decisions. Call it before stating any number.', parameters: {} },
  { name: 'get_waiting_costs', description: 'What waiting for an answer cost over the last 30 days by market, direction and minutes, and the hold fee per hour.', parameters: {} },
  { name: 'open_hold', description: 'Holds a price now, because the person asked for it in this message. Spends only the asking fee from the purse.', parameters: {
    asset: { type: 'string', enum: ASSETS }, side: { type: 'string', enum: ['buy', 'sell'] },
    size_usdt: { type: 'number', description: '10 to 500' }, minutes: { type: 'number', enum: [...WINDOWS] } } },
  { name: 'say_no', description: 'Lets a hold go because the person said they do not want it.', parameters: { card: { type: 'integer' } } },
  { name: 'propose_settings', description: 'Drafts a settings change as a card; it applies only when the person presses Apply. Use only the fields the person mentioned.', parameters: {
    assets: { type: ['array', 'null'], items: { type: 'string', enum: ASSETS } }, sides: { type: ['string', 'null'], enum: ['both', 'buy', 'sell', null] },
    sizeUsdt: { type: ['number', 'null'] }, minEdgeBps: { type: ['number', 'null'], description: 'risk appetite for small edges, in hundredths of a percent' },
    questionsPerDay: { type: ['number', 'null'], description: 'trade frequency' }, feeBudgetPerDay: { type: ['number', 'null'], description: 'risk appetite: most USDT spent on asking per day' },
    maxWindowMin: { type: ['number', 'null'], enum: [...WINDOWS, null] }, autoCashOut: { type: ['boolean', 'null'] },
    quietFrom: { type: ['number', 'null'], description: 'minutes after midnight' }, quietTo: { type: ['number', 'null'], description: 'minutes after midnight' } } },
].map(t => ({ type: 'function', function: { name: t.name, description: t.description, strict: true, parameters: {
  type: 'object', properties: t.parameters, required: Object.keys(t.parameters), additionalProperties: false } } }));

export interface Proposal { id: number; change: Record<string, unknown>; status: 'draft' | 'applied' | 'dropped' }
export interface Turn { role: 'user' | 'assistant'; text: string }

const money = (x: number | undefined, digits = 2) => x === undefined ? null : `${x.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} USDT`;
const amount = (token: string, x: number) => token === 'USDT' ? money(x)! : `${x.toFixed(token === 'WHSK' ? 1 : token === 'WETH' ? 5 : 6)} ${token}`;

const cardView = (c: Card) => ({
  card: c.id, market: c.asset, side: c.side, status: c.status, youPay: amount(c.payToken, c.pay), youReceive: amount(c.receiveToken, c.receive),
  heldPrice: money(c.price, c.asset === 'WHSK' ? 5 : 2), poolPriceNow: money(c.poolPriceThen ?? c.nowPrice, c.asset === 'WHSK' ? 5 : 2),
  askingFeeSoFar: money(c.feePaid ?? c.feeNow ?? 0, 3), askingFeeAtMost: money(c.fee, 3), heldForMinutes: c.windowMin,
  savedAgainstThePool: money(c.savedUsdt), gainIfCashedOutNow: money(c.closedAt === undefined && (c.gainNow ?? 0) > 0 ? c.gainNow : undefined), gainCashedOut: money(c.gain),
});

/** What is held, in one sentence: the same words with and without a model. */
const heldWords = (c: Card, lang: Lang): string => {
  const [pay, get, fee] = [amount(c.payToken, c.pay), amount(c.receiveToken, c.receive), money(c.fee, 3)];
  return {
    en: `Held: pay ${pay}, receive ${get}, for ${c.windowMin} minutes. The most it can cost you is ${fee}.`,
    ko: `가격을 잡아 두었어요: ${pay} → ${get}, ${c.windowMin}분 동안. 최대 비용은 ${fee}예요.`,
    zh: `价格已冻住：付 ${pay}，得 ${get}，保留 ${c.windowMin} 分钟，最多花 ${fee}。`,
  }[lang];
};

export class Chat {
  turns: Turn[] = [];
  proposals: Proposal[] = [];
  private lang: Lang = 'en';
  private next = 1;
  readonly engine: Engine;
  readonly cfg: LlmConfig | null;

  constructor(engine: Engine, cfg: LlmConfig | null) { this.engine = engine; this.cfg = cfg; }

  private status() {
    const e = this.engine;
    return {
      market: e.market.map(r => ({
        asset: r.asset, exchange: r.ref ? round(r.ref.mid, 4) : null, poolBuyPrice: r.buyPrice && round(r.buyPrice, 4), poolSellPrice: r.sellPrice && round(r.sellPrice, 4),
        buyingOnPool: words(r.buyEdge), sellingOnPool: words(r.sellEdge),
      })),
      decisions: Object.fromEntries(Object.entries(e.decisions).map(([k, d]) => [k, { choice: d.choice, why: d.why }])),
      openQuestions: e.cards.filter(c => c.closedAt === undefined).map(c => ({ ...cardView(c), minutesLeft: round((c.expiry - e.fork.now()) / 60, 0) })),
      closedQuestions: e.cards.filter(c => c.closedAt !== undefined).slice(-12).map(cardView),
      purse: { balance: money(e.purse.balance, 3), leftToSpendOnAskingToday: money(Math.max(0, e.budgetLeft())), setAsideForOpenHolds: money(e.cards.filter(c => c.status === 'open').reduce((a, c) => a + c.fee, 0), 3) },
      results: {
        questions: e.summary().questions, answeredYes: e.summary().yes, answeredNo: e.summary().no, cashedOutWithoutAnAnswer: e.summary().cashedOut,
        paidForAsking: money(e.summary().fees, 3), savedByHeldPrices: money(e.summary().saved), gainsCashedOutToThePurse: money(e.summary().gains), netResultOfAsking: money(e.summary().net),
      },
      positionsFromHolds: e.summary().positions.filter(p => p.qty !== 0).map(p => ({ asset: p.asset, quantity: round(p.qty, 6), pnlUsdt: p.pnl === null ? null : round(p.pnl, 2) })),
      wallet: e.wallet, settings: e.settings, paused: e.paused, expectedAnswerMinutes: round(e.expectedMinutes(), 0),
    };
  }

  async run(name: string, args: Record<string, any>): Promise<unknown> {
    const e = this.engine;
    switch (name) {
      case 'get_status': return this.status();
      case 'get_waiting_costs': return Object.fromEntries(Object.entries(stats.markets).map(([k, m]) => [k, {
        waiting: Object.fromEntries(Object.entries(m.wait).map(([h, w]) => [`${h} min`, { percent: round(w.mean / 100, 3), worst1in20Percent: round(w.p95 / 100, 2), discountGone: `${round(w.gone * 100, 0)}%` }])),
        holdFeePercentPerHour: round(Math.max(stats.floorBpsPerHour, stats.load * (m.lossPerHour ?? 2.5)) / 100, 4),
      }]));
      case 'open_hold': {
        const asset = args.asset as Asset;
        const side = args.side as Side;
        const size = Math.min(500, Math.max(10, Number(args.size_usdt)));
        const windowMin = WINDOWS.find(w => w === Number(args.minutes));
        if (!ASSETS.includes(asset) || (side !== 'buy' && side !== 'sell') || !windowMin || !Number.isFinite(size)) return { error: 'not a market, direction, size or time I can hold' };
        if (!e.allowed(asset, side)) return { error: 'This market or direction is switched off in the settings. The person can change them on a settings card.' };
        const d = e.consider(asset, side, size);
        const card = await e.ask(asset, side, { ...d, choice: 'hold', why: 'worth-it' }, { sizeUsdt: size, windowMin, byPerson: true });
        return card ? { ...cardView(card), say: heldWords(card, this.lang) } : { error: 'not opened' };
      }
      case 'say_no': return cardView(await e.answer(Number(args.card), 'no'));
      case 'propose_settings': {
        const current: Record<string, unknown> = { ...e.settings, ...e.settings.clock };
        const change = Object.fromEntries(Object.entries(args).filter(([k, v]) => v !== null && v !== undefined && JSON.stringify(v) !== JSON.stringify(current[k])));
        if (!Object.keys(change).length) return { error: 'nothing to change' };
        applySettings(e.settings, change);
        const proposal: Proposal = { id: this.next++, change, status: 'draft' };
        this.proposals.push(proposal);
        e.changed();
        return { card: 'shown to the person', proposal };
      }
      default: return { error: 'unknown tool' };
    }
  }

  async say(text: string, lang: Lang): Promise<string> {
    this.turns.push({ role: 'user', text });
    this.lang = lang;
    let answer: string;
    try {
      answer = this.cfg ? await this.model(lang) : await this.rules(text, lang);
    } catch (error) {
      answer = { en: 'I could not answer that: ', ko: '답하지 못했어요: ', zh: '没能回答：' }[lang] + (error as Error).message.slice(0, 140);
    }
    this.turns.push({ role: 'assistant', text: answer });
    this.engine.changed();
    return answer;
  }

  private async model(lang: Lang): Promise<string> {
    const messages: any[] = [
      { role: 'system', content: 'You are Jamkkan (잠깐, Korean for "hold on"), a trading agent on HSKSwap, HSK Chain. You find orders that are better than the exchanges, hold the price in the desk, and ask the person. '
        + 'You cannot say yes for them, cannot move their money, cannot change settings; you can only spend the asking purse, let a hold go, and draft a settings card that they apply themselves. '
        + 'When they ask you to hold a price, call open_hold at once and report what is held: asking them again would cost them the price. A hold commits them to nothing. When it is refused, say why in plain words. '
        + 'If asked to buy or sell for them without asking, or to say yes, explain that only their own signature can do that. '
        + 'Numbers come from tools only. Say them in your own words: never show the name of a field, a tool or a setting as it is written in the data. A hold costs its fee by the second, at most the full fee, and nothing else. '
        + 'Asked about cost, gain or profit and loss: give paidForAsking, savedByHeldPrices, gainsCashedOutToThePurse and netResultOfAsking in plain words. '
        + 'After propose_settings: one sentence on what the card would change and that it applies when they press the button. '
        + `The buttons the person sees are called: ${BUTTONS[lang]}. Answer in ${LANGUAGE[lang]}, two to five short sentences on one line, plain words, percent instead of bps, times in minutes or hours. No advice on whether to buy, no hype.` },
      ...this.turns.slice(-12).map(t => ({ role: t.role, content: t.text })),
    ];
    for (let i = 0; i < 5; i++) {
      const m = await complete(this.cfg!, { messages, tools: TOOLS, parallel_tool_calls: false }, 30_000);
      if (!m.tool_calls?.length) return String(m.content ?? '').trim();
      messages.push(m);
      for (const call of m.tool_calls) {
        let result: unknown;
        try { result = await this.run(call.function.name, JSON.parse(call.function.arguments || '{}')); } catch (error) { result = { error: (error as Error).message }; }
        // what is held is said in fixed words, not in the model's
        const say = (result as { say?: string } | null)?.say;
        if (say) return say;
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    return { en: 'Please try that again.', ko: '다시 한번 말해 주세요.', zh: '请再说一次。' }[lang];
  }

  /** Without a model key: a handful of plain commands, so the demo never depends on a paid service. */
  private async rules(text: string, lang: Lang): Promise<string> {
    const t = text.toLowerCase();
    const asset = /btc|비트|比特/.test(t) ? 'WBTC' : /eth|이더|以太/.test(t) ? 'WETH' : /hsk/.test(t) ? 'WHSK' : null;
    const size = Number(/(\d+(?:\.\d+)?)\s*(?:usdt|\$|달러|美元)/.exec(t)?.[1] ?? NaN);
    if (/hold|잡아|冻|留/.test(t) && asset) {
      const side: Side = /sell|팔|卖/.test(t) ? 'sell' : 'buy';
      const minutes = /8\s*(h|시간|小时)/.test(t) ? 480 : /4\s*(h|시간|小时)/.test(t) ? 240 : /2\s*(h|시간|小时)/.test(t) ? 120 : /30/.test(t) ? 30 : 60;
      const r = await this.run('open_hold', { asset, side, size_usdt: Number.isFinite(size) ? size : 100, minutes }) as any;
      if (r.error) throw new Error(r.error);
      return r.say;
    }
    if (/only|만 |只/.test(t) && asset) {
      await this.run('propose_settings', { assets: ASSETS.filter(a => (a === 'WBTC' && /btc|비트|比特/.test(t)) || (a === 'WETH' && /eth|이더|以太/.test(t)) || (a === 'WHSK' && /hsk/.test(t))) });
      return { en: 'I drafted that setting. It applies when you press Apply.', ko: '설정 카드를 만들었어요. 적용을 누르면 바뀌어요.', zh: '设置卡片已起草，点“应用”才会生效。' }[lang];
    }
    const s = this.engine.summary();
    return {
      en: `${s.questions} questions so far: ${s.yes} yes, ${s.no} no, ${s.cashedOut} cashed out. Asking has cost ${s.fees.toFixed(3)} USDT, the held prices saved ${s.saved.toFixed(2)} USDT, cash-outs brought ${s.gains.toFixed(2)} USDT.`,
      ko: `지금까지 질문 ${s.questions}번: 예 ${s.yes}, 아니오 ${s.no}, 자동 정산 ${s.cashedOut}. 물어보는 데 ${s.fees.toFixed(3)} USDT를 썼고, 잡아 둔 가격으로 ${s.saved.toFixed(2)} USDT를 아꼈고, 정산으로 ${s.gains.toFixed(2)} USDT를 받았어요.`,
      zh: `目前问了 ${s.questions} 次：同意 ${s.yes}，拒绝 ${s.no}，自动兑现 ${s.cashedOut}。提问共花 ${s.fees.toFixed(3)} USDT，冻住的价格省下 ${s.saved.toFixed(2)} USDT，兑现得到 ${s.gains.toFixed(2)} USDT。`,
    }[lang];
  }

  decideProposal(id: number, apply: boolean) {
    const p = this.proposals.find(x => x.id === id && x.status === 'draft');
    if (!p) throw new Error('That card is closed');
    if (apply) this.engine.change(p.change);
    p.status = apply ? 'applied' : 'dropped';
    this.engine.changed();
  }
}

const words = (edge: number | null): string | null => edge === null ? null : `${round(Math.abs(edge) / 100, 2)}% ${edge >= 0 ? 'better' : 'worse'} than the exchanges, costs included`;
