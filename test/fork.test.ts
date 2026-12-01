// The whole loop on a private fork of HSK Chain mainnet. Needs Foundry's anvil and the public RPC:
//   JAMKKAN_FORK=1 node --test test/fork.test.ts
// The pools, tokens and Permit2 are the real ones; the exchange prices are set by the tests.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, test } from 'node:test';
import { decodeEventLog } from 'viem';
import { deskAbi, erc20Abi } from '../src/abi.ts';
import { factsHash, fromUnits, fromUsdt, quoteOut, quoteTypedData, randomSalt, readHold, units, usdt, wallet } from '../src/chain.ts';
import { ASSETS, MARKETS, USDT, hskChain } from '../src/config.ts';
import type { Asset, Side } from '../src/config.ts';
import { Engine, Refused } from '../src/engine.ts';
import type { Feeds } from '../src/feeds.ts';
import { Chat } from '../src/llm.ts';
import { startFork } from '../src/fork.ts';
import type { Fork } from '../src/fork.ts';
import { serve } from '../src/server.ts';
import { DEFAULTS } from '../src/settings.ts';

const on = process.env.JAMKKAN_FORK === '1';
let fork: Fork;
let send: Fork['send'];
let engine: Engine;
let chat: Chat;
const mids: Record<Asset, number> = { WHSK: 1, WETH: 1, WBTC: 1 };
const feeds: Feeds = {
  references: async () => Object.fromEntries(ASSETS.map(a => [a, { mid: mids[a], sources: 3, spreadBps: 5, at: Date.now() }])) as never,
  vols: async () => ({ WHSK: null, WETH: null, WBTC: null }),
};

async function poolPrice(asset: Asset, side: Side, size = 100): Promise<number> {
  if (side === 'buy') return size / fromUnits(asset, await quoteOut(fork.client, asset, 'buy', usdt(size)));
  const qty = size / await poolPrice(asset, 'buy', 10);
  return fromUsdt(await quoteOut(fork.client, asset, 'sell', units(asset, qty))) / qty;
}

/** Puts the exchanges where a 100 USDT order on the pool is better than them by this much; both directions of the other markets are left alone. */
async function edge(asset: Asset, side: Side, bps: number) {
  const price = await poolPrice(asset, side);
  mids[asset] = side === 'buy' ? price * (1 + bps / 1e4) : price / (1 + bps / 1e4);
  engine.refs = await feeds.references();
  await engine.refreshMarket();
}

before(async () => {
  if (!on) return;
  fork = await startFork({ port: 8755 });
  send = fork.send;
  engine = new Engine(fork, feeds);
  engine.paused = true;         // the tests press the buttons
  chat = new Chat(engine, null);
  for (const a of ASSETS) mids[a] = await poolPrice(a, 'buy');
  await engine.refreshMarket();
  await engine.refreshMoney();
}, { timeout: 120_000 });
after(() => { if (on) fork.stop(); });

async function fresh() {
  fork.send = send;
  for (const c of engine.cards.filter(x => x.closedAt === undefined)) {
    await engine.answer(c.id, 'no').catch(() => undefined);
    if (c.closedAt === undefined && c.holdId !== null) { await fork.jump(Math.max(1, c.expiry - fork.now() + 2)); await engine.tick(); }
  }
  engine.settings = { ...DEFAULTS, clock: { utcOffsetMin: 540, quietFrom: 0, quietTo: 0 }, feeBudgetPerDay: 20 }; // awake, whatever the time on the fork
  engine.writer = null;
  engine.paused = true;
  engine.answers = [];
  await fork.jump(8 * 60); // the averages catch up with what earlier tests did to the pools
  // a new agent budget for every test
  await fork.send('person', 'setAgent', [fork.accounts.agent.address, Math.floor(fork.now()) + 30 * 86400, usdt(1.5), usdt(20), usdt(500)]);
  await engine.refreshMoney();
}

const hold = async (asset: Asset, side: Side, minutes = 60, size = 100, better = 80) => {
  await edge(asset, side, better);
  const r = await chat.run('open_hold', { asset, side, size_usdt: size, minutes }) as any;
  assert.ok(r.card, JSON.stringify(r));
  return r;
};
const card = (id: number) => engine.cards.find(c => c.id === id)!;
const opt = { skip: !on, timeout: 180_000 };

test('a held price survives somebody else trading, and yes costs one signature', opt, async () => {
  await fresh();
  const wallet0 = { ...engine.wallet };
  const { card: id } = await hold('WETH', 'buy');
  const c = card(id);
  assert.equal(c.status, 'open');
  await fork.trade('WETH', 'buy', 1200);
  await fork.jump(40 * 60);
  const done = await engine.answer(id, 'yes');
  assert.equal(done.status, 'taken');
  assert.ok(done.savedUsdt! > 2, `saved ${done.savedUsdt}`);
  assert.ok(Math.abs(wallet0.USDT - engine.wallet.USDT - 100) < 1e-6, 'paid exactly the held price');
  assert.ok(Math.abs(engine.wallet.WETH - wallet0.WETH - c.receive) < 1e-9, 'received exactly what was on hold');
  assert.ok(done.feePaid! < c.fee, 'only the minutes used');
  const receipt = await fork.client.getTransactionReceipt({ hash: c.openTx! });
  const opened = receipt.logs.map(l => { try { return decodeEventLog({ abi: deskAbi, data: l.data, topics: l.topics }) as any; } catch { return null; } }).find(e => e?.eventName === 'Opened');
  assert.equal(opened.args.reason, factsHash(c.facts), 'the facts on the card hash to what is on chain');
});

test('no, and no answer, cost the fee and nothing else', opt, async () => {
  await fresh();
  const wallet0 = { ...engine.wallet };
  const first = await hold('WBTC', 'buy');
  const no = await engine.answer(first.card, 'no');
  assert.equal(no.status, 'letGo');
  const second = await hold('WBTC', 'buy', 30);
  engine.settings = { ...engine.settings, autoCashOut: false };
  await fork.jump(31 * 60);
  await engine.tick();
  assert.equal(card(second.card).status, 'letGo');
  assert.ok(Math.abs(card(second.card).feePaid! - card(second.card).fee) < 1e-9, 'the full fee');
  assert.deepEqual(engine.wallet, wallet0, 'the wallet did not move');
});

test('nobody answers but the price moved: the gain goes to the purse', opt, async () => {
  await fresh();
  const { card: id } = await hold('WBTC', 'buy', 30);
  const purse = engine.purse.balance;
  await fork.trade('WBTC', 'buy', 1200);
  await fork.jump(28.8 * 60);
  await engine.tick();
  assert.equal(card(id).status, 'cashedOut');
  assert.ok(card(id).gain! > 1, `gain ${card(id).gain}`);
  assert.ok(engine.purse.balance > purse + 1);
});

test('"no" to a hold that is ahead keeps the gain for the person', opt, async () => {
  await fresh();
  const { card: id } = await hold('WBTC', 'buy', 60);
  await fork.trade('WBTC', 'buy', 1200);
  const purse = engine.purse.balance;
  const done = await engine.answer(id, 'no');
  assert.equal(done.status, 'cashedOut');
  assert.ok(done.gain! > 1 && engine.purse.balance > purse + 1, `gain ${done.gain}`);
  assert.equal(engine.summary().no > 0, true);
});

test('"no" to a hold that is ahead is never dropped: a failed cash-out is tried again', opt, async () => {
  await fresh();
  const { card: id } = await hold('WBTC', 'buy', 60);
  await fork.trade('WBTC', 'buy', 1200);
  let failing = true;
  fork.send = async (from, fn, args) => { if (fn === 'cashOut' && failing) throw new Error('NoGain'); return send(from, fn, args); };
  const c = await engine.answer(id, 'no');
  assert.equal(c.status, 'open');
  assert.equal(c.leaving, true);
  await assert.rejects(engine.answer(id, 'yes'), /said no/);
  await engine.tick();
  assert.equal(card(id).status, 'open', 'still trying');
  failing = false;
  const purse = engine.purse.balance;
  await engine.tick();
  assert.equal(card(id).status, 'cashedOut');
  assert.ok(engine.purse.balance > purse + 1);
});

test('"no" with a gain that disappears: it is let go after a few minutes, not at once and not at the end', opt, async () => {
  await fresh();
  const { card: id } = await hold('WBTC', 'buy', 60);
  await fork.trade('WBTC', 'buy', 1200);
  fork.send = async (from, fn, args) => { if (fn === 'cashOut') throw new Error('NoGain'); return send(from, fn, args); };
  await engine.answer(id, 'no');
  await fork.trade('WBTC', 'sell', 1600);
  await engine.tick();
  assert.equal(card(id).status, 'open', 'a dip is not the end');
  await fork.jump(5 * 60 + 2);
  await engine.tick();
  assert.equal(card(id).status, 'letGo');
  assert.ok(card(id).feePaid! <= Math.max(card(id).minFee, card(id).fee * 0.15) + 1e-9, `some minutes of ${card(id).fee}, not the window: ${card(id).feePaid}`);
});

test('"no" while the node does not answer drops nothing', opt, async () => {
  await fresh();
  const { card: id } = await hold('WBTC', 'buy', 60);
  await fork.trade('WBTC', 'buy', 1200);
  const tryCall = fork.tryCall;
  fork.tryCall = async () => 'HTTP request failed. Status: 429';
  const c = await engine.answer(id, 'no');
  assert.equal(c.status, 'open');
  assert.equal(c.leaving, true);
  await engine.tick();
  assert.equal(card(id).status, 'open');
  fork.tryCall = tryCall;
  await engine.tick();
  assert.equal(card(id).status, 'cashedOut');
  assert.ok(card(id).gain! > 1);
});

test('a pool that is pushed far down at the end is sold into only at the last call', opt, async () => {
  await fresh();
  const { card: id } = await hold('WBTC', 'buy', 30);
  const c = card(id);
  await fork.trade('WBTC', 'buy', 2400);
  await fork.jump(c.expiry - fork.now() - 170);
  mids.WBTC = await poolPrice('WBTC', 'buy'); // the exchanges agree with the higher price
  await fork.trade('WBTC', 'sell', 1400);     // and somebody pushes the pool away from them
  await engine.tick();
  assert.equal(c.status, 'open', 'guarded by the contract');
  await fork.jump(c.expiry - fork.now() - 50);
  await engine.tick();
  assert.equal(c.status, 'open', 'it may come back');
  await fork.jump(c.expiry - fork.now() - 25);
  await engine.tick();
  assert.equal(c.status, 'cashedOut', 'less than it was, but not nothing');
  assert.ok(c.gain! > 0);
});

test('the agent takes a gain some minutes before the end, but not while the person is signing', opt, async () => {
  await fresh();
  const { card: id } = await hold('WBTC', 'buy', 30);
  const c = card(id);
  assert.ok(c.expiry - c.answerBy >= 180 && c.expiry - c.answerBy <= 300, `${c.expiry - c.answerBy} s before the end`);
  await fork.trade('WBTC', 'buy', 1200);
  await fork.jump(c.answerBy - fork.now() - 20);
  await engine.tick();
  assert.equal(c.status, 'open', 'not yet');
  engine.signing(c);
  await fork.jump(60);
  await engine.tick();
  assert.equal(c.status, 'open', 'the signature is on the screen');
  assert.equal((await engine.answer(id, 'yes')).status, 'taken');
});

test('the agent key cannot take, forge, or empty the purse, the owner cannot bring a pool', opt, async () => {
  await fresh();
  const { card: id } = await hold('WHSK', 'sell');
  const c = card(id);
  assert.equal(await fork.tryCall('agent', 'take', [BigInt(c.holdId!)]), 'NotTrader');
  assert.equal(await fork.tryCall('agent', 'withdrawPurse', [1_000_000n]), 'PurseTooSmall');
  assert.equal(await fork.tryCall('agent', 'withdraw', [USDT, 1n]), 'NotOwner');
  assert.equal(await fork.tryCall('other', 'letGo', [BigInt(c.holdId!)]), 'NotAllowed');
  assert.equal(await fork.tryCall('writer', 'setMarket', [fork.accounts.other.address, true, 420, 300, 500]), 'BadMarket');
  await engine.answer(id, 'yes');
  assert.equal(card(id).status, 'taken', 'a sell hold is taken the same way');
});

test('an order worse than the exchanges is not held, whatever its size', opt, async () => {
  await fresh();
  await edge('WETH', 'buy', -10);
  const r = await chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 100, minutes: 60 }).catch(e => ({ error: e.message })) as any;
  assert.match(r.error, /worse than the exchanges/);
  // 100 USDT is 0.8% better, 500 USDT moves the pool too far: the order is priced at its own size
  await edge('WETH', 'buy', 80);
  await assert.rejects(chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 500, minutes: 60 }), /worse than the exchanges/);
  assert.equal(engine.cards.filter(c => c.closedAt === undefined).length, 0);
});

test('a hold is never filled worse than the exchanges, even if the pool moves after the quote', opt, async () => {
  await fresh();
  await edge('WETH', 'buy', 5);
  const p = await engine.price('WETH', 'buy', 100, 60);
  assert.ok(p.receive * p.exchange >= p.pay, 'better than the exchanges when quoted');
  assert.ok(fromUnits('WETH', p.minOut) * p.exchange >= p.pay * 0.999999, 'and the least it accepts is the exchange price');
  await fork.trade('WETH', 'buy', 30); // a small trade by somebody else is enough
  const card0 = (engine as any).buildCard(engine.consider('WETH', 'buy', 100, p.edgeBps), p);
  await assert.rejects((engine as any).openHold(card0, p), /PriceMoved/);
});

test('the price is read again after the model wrote, and a market that turned is left alone', opt, async () => {
  await fresh();
  await edge('WETH', 'buy', 120);
  const before = await fork.client.readContract({ address: fork.desk, abi: deskAbi, functionName: 'holdCount' }) as bigint;
  engine.answers = [240, 240, 240];
  const writing = () => new Promise(r => setTimeout(r, 700));
  engine.writer = { write: async () => { mids.WETH *= 0.975; await writing(); return { ask: true, headline: 'old', note: 'old' }; } };
  await assert.rejects(engine.ask('WETH', 'buy', engine.consider('WETH', 'buy')), (e: Error) => e instanceof Refused && /worse than the exchanges/.test(e.message));
  assert.equal(await fork.client.readContract({ address: fork.desk, abi: deskAbi, functionName: 'holdCount' }), before, 'nothing was opened');
  // a smaller move: held at the new price, without the old words
  await edge('WETH', 'buy', 120);
  engine.writer = { write: async () => { mids.WETH *= 0.998; await writing(); return { ask: true, headline: 'old', note: 'old' }; } };
  const c = (await engine.ask('WETH', 'buy', engine.consider('WETH', 'buy')))!;
  assert.equal(c.status, 'open');
  assert.equal(c.headline, undefined);
  assert.ok(c.edgeBps < 105 && c.edgeBps > 95, String(c.edgeBps));
  assert.equal((c.facts as any).edgeBps, Number(c.edgeBps.toFixed(1)));
});

test('a hold whose receipt got lost, or that the person opened alone, comes back as a card', opt, async () => {
  await fresh();
  await edge('WETH', 'buy', 80);
  fork.send = async (from, fn, args) => { const sent = await send(from, fn, args); if (fn === 'open') throw new Error('timeout'); return sent; };
  await assert.rejects(chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 50, minutes: 60 }), /timeout/);
  fork.send = send;
  await engine.tick();
  const lost = engine.cards.at(-1)!;
  assert.equal(lost.status, 'open');
  assert.equal(lost.asset, 'WETH');
  assert.ok(Math.abs(lost.pay - 50) < 1e-6 && lost.expiry - lost.openedAt === 3600);
  assert.equal((await engine.answer(lost.id, 'yes')).status, 'taken');
  const cards = engine.cards.length;
  await engine.tick();
  assert.equal(engine.cards.length, cards, 'once');
});

test('a yes whose receipt got lost stays with its question', opt, async () => {
  await fresh();
  await edge('WHSK', 'buy', 60);
  const plain = (await engine.ask('WHSK', 'buy', engine.consider('WHSK', 'buy')))!;
  if (plain.holdId !== null) { await engine.answer(plain.id, 'no'); Object.assign(plain, { holdId: null, status: 'asking', closedAt: undefined, answerMin: undefined, expiry: fork.now() + 1800 }); }
  fork.send = async (from, fn, args) => { const sent = await send(from, fn, args); if (fn === 'open') throw new Error('timeout'); return sent; };
  await assert.rejects(engine.secure(plain.id), /timeout/);
  fork.send = send;
  const cards = engine.cards.length;
  await engine.tick();
  assert.equal(engine.cards.length, cards, 'no second card');
  assert.equal(plain.status, 'open');
  assert.ok(plain.holdId! > 0);
  const id = plain.holdId;
  assert.equal((await engine.secure(plain.id)).holdId, id, 'and no second hold');
  assert.equal((await engine.answer(plain.id, 'yes')).status, 'taken');
});

test('the hold is the one in the receipt, also when somebody else opens at the same moment', opt, async () => {
  await fresh();
  await edge('WETH', 'buy', 80);
  const { other, quoter } = fork.accounts;
  const w = wallet(fork.rpc, other);
  const send = async (address: any, abi: any, functionName: string, args: any[]) =>
    fork.client.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi, functionName, args, account: other, chain: hskChain } as never), pollingInterval: 50 });
  await send(USDT, erc20Abi, 'approve', [fork.desk, usdt(10)]);
  await send(fork.desk, deskAbi, 'fundPurse', [other.address, usdt(10)]);
  const open = async () => {
    const amountIn = usdt(20);
    const quote = { trader: other.address, asset: MARKETS.WBTC.token, buy: true, amountIn, minOut: 1n, fee: usdt(0.1), minFee: usdt(0.05), window: 1800,
      deadline: Math.floor(fork.now()) + 90, salt: randomSalt() };
    await fork.send('other', 'open', [quote, await quoter.signTypedData(quoteTypedData(fork.desk, quote)), factsHash({})]);
  };
  const [r] = await Promise.all([chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 50, minutes: 60 }) as Promise<any>, open(), open()]);
  const h = await readHold(fork.client, fork.desk, BigInt(card(r.card).holdId!));
  assert.equal(h.trader, fork.accounts.person.address);
  assert.equal(h.asset.toLowerCase(), MARKETS.WETH.token.toLowerCase());
  await engine.answer(r.card, 'no');
});

test('a hold the person takes with their own wallet is booked, and the loop goes on', opt, async () => {
  await fresh();
  const a = await hold('WBTC', 'buy', 60, 50);
  const b = await hold('WHSK', 'buy', 60, 50);
  const { person } = fork.accounts;
  const w = wallet(fork.rpc, person);
  for (const [address, abi, functionName, args] of [[USDT, erc20Abi, 'approve', [fork.desk, usdt(100)]], [fork.desk, deskAbi, 'take', [BigInt(card(a.card).holdId!)]]] as any[]) {
    await fork.client.waitForTransactionReceipt({ hash: await w.writeContract({ address, abi, functionName, args, account: person, chain: hskChain } as never), pollingInterval: 50 });
  }
  await engine.tick();
  assert.equal(card(a.card).status, 'taken');
  assert.ok(card(a.card).feePaid! >= card(a.card).minFee);
  assert.equal(card(b.card).status, 'open', 'the other hold is still watched');
  await fork.jump(61 * 60);
  // anybody may clear a hold that ran out; the agent books that too
  await fork.send('other', 'letGo', [BigInt(card(b.card).holdId!)]);
  await engine.tick();
  assert.equal(card(b.card).status, 'letGo');
  await assert.rejects(engine.answer(b.card, 'yes'), /closed/);
});

test('an order the desk refuses costs no model call and is not tried again at once', opt, async () => {
  await fresh();
  let calls = 0;
  engine.writer = { write: async () => { calls++; return { ask: true, headline: 'h', note: 'n' }; } };
  for (const a of ASSETS) mids[a] = await poolPrice(a, 'buy');
  await edge('WETH', 'buy', 150);
  await edge('WBTC', 'buy', 100);
  // WETH holds are out of reach: the desk has no such market any more
  await fork.send('writer', 'setMarket', [MARKETS.WETH.token, false, 420, 300, 500]);
  (engine as any).asked = [];
  (engine as any).lastAsk.clear();
  (engine as any).lastRefused.clear();
  engine.answers = [60, 60, 60, 60];
  engine.paused = false;
  try {
    await engine.tick();
    const refused = engine.notes.filter(n => n.kind === 'refused');
    assert.equal(refused.length, 1, JSON.stringify(refused));
    assert.match(String(refused[0].data.why), /does not trade this market/);
    assert.equal(calls, 1, 'the model wrote about the order that could be held, not about the other one');
    assert.equal(engine.cards.at(-1)!.asset, 'WBTC');
    (engine as any).asked = [];
    await engine.tick();
    assert.equal(engine.notes.filter(n => n.kind === 'refused').length, 1, 'not tried again at once');
  } finally {
    engine.paused = true;
    await fork.send('writer', 'setMarket', [MARKETS.WETH.token, true, 420, 300, 500]);
  }
});

test('yes to a question without a hold: the price on the screen is held first, or the person looks again', opt, async () => {
  await fresh();
  await edge('WHSK', 'buy', 60);
  const d = engine.consider('WHSK', 'buy');
  const plain = (await engine.ask('WHSK', 'buy', { ...d, choice: 'ask' }))!;
  // whatever the rule says about this market today, the card under test has no hold
  if (plain.holdId !== null) { await engine.answer(plain.id, 'no'); Object.assign(plain, { holdId: null, status: 'asking', closedAt: undefined, answerMin: undefined, expiry: fork.now() + 1800 }); }
  await assert.rejects(engine.answer(plain.id, 'yes'), /Open the hold first/);
  const shown = plain.receive;
  await fork.trade('WHSK', 'buy', 200);
  mids.WHSK *= 1.05; // the exchanges moved up too, so the order is still good, only dearer than the card says
  engine.refs = await feeds.references();
  await assert.rejects(engine.secure(plain.id), (e: Error) => e instanceof Refused && /look again/.test(e.message));
  assert.ok(plain.receive < shown, 'the card shows the new price');
  assert.equal(plain.headline, undefined);
  assert.equal((plain.facts as any).poolPrice, Number(plain.price.toFixed(6)));
  const now = plain.receive;
  const held = await engine.secure(plain.id);
  assert.equal(held.status, 'open');
  assert.equal(held.answerMin, undefined, 'not answered yet');
  assert.ok(held.receive >= now * 0.9995, 'held at the price on the screen');
  assert.equal((await engine.answer(plain.id, 'yes')).status, 'taken');
});

test('two orders at once do not spend the same budget', opt, async () => {
  await fresh();
  await edge('WHSK', 'buy', 60);
  await edge('WETH', 'buy', 80);
  const plain = (await engine.ask('WHSK', 'buy', engine.consider('WHSK', 'buy')))!;
  if (plain.holdId !== null) { await engine.answer(plain.id, 'no'); Object.assign(plain, { holdId: null, status: 'asking', closedAt: undefined, answerMin: undefined, expiry: fork.now() + 1800 }); }
  assert.ok(plain.yesFee! > 0 && plain.yesFeeMax! >= plain.yesFee!, 'the cost of a yes is on the card');
  const spent = engine.purse.spentToday;
  engine.settings = { ...engine.settings, feeBudgetPerDay: spent + 0.05 };
  const results = await Promise.allSettled([chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 50, minutes: 60 }), engine.secure(plain.id)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, JSON.stringify(results.map(r => r.status === 'rejected' ? String(r.reason) : 'ok')));
  await engine.refreshMoney();
  assert.ok(engine.purse.spentToday <= spent + 0.05 + 1e-9);
});

test('two clicks at once close a hold once', opt, async () => {
  await fresh();
  const { card: id } = await hold('WETH', 'buy', 60, 50);
  const results = await Promise.allSettled([engine.answer(id, 'yes'), engine.answer(id, 'yes'), engine.answer(id, 'no'), engine.cashOut(id), engine.tick()]);
  assert.equal(results.slice(0, 4).filter(r => r.status === 'fulfilled').length, 1, JSON.stringify(results.map(r => r.status)));
  assert.equal(card(id).status, 'taken');
});

test('chat holds stay inside the settings and the budget', opt, async () => {
  await fresh();
  await edge('WETH', 'buy', 80);
  engine.settings = { ...engine.settings, assets: ['WBTC'] };
  assert.match((await chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 50, minutes: 60 }) as any).error, /switched off/);
  engine.settings = { ...engine.settings, assets: [...ASSETS], sides: 'sell' };
  assert.match((await chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 50, minutes: 60 }) as any).error, /switched off/);
  engine.settings = { ...engine.settings, sides: 'both', feeBudgetPerDay: 0 };
  await assert.rejects(chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 50, minutes: 60 }), /today's budget/);
  for (const bad of [{ minutes: 45 }, { asset: 'DOGE' }, { side: 'up' }, { size_usdt: 'many' }]) {
    assert.ok((await chat.run('open_hold', { asset: 'WETH', side: 'buy', size_usdt: 50, minutes: 60, ...bad }) as any).error, JSON.stringify(bad));
  }
});

test('without a model key the chat still holds a price on plain words', opt, async () => {
  await fresh();
  await edge('WETH', 'sell', 80);
  assert.match(await chat.say('Hold 50 USDT of ETH for 1 hour', 'en'), /worse than the exchanges/);
  const answer = await chat.say('Hold 50 USDT of ETH to sell for 1 hour', 'en');
  assert.match(answer, /^Held: pay 0\.0\d+ WETH, receive \d+\.\d\d USDT, for 60 minutes\. The most it can cost you is 0\.\d+ USDT\.$/);
  const open = engine.cards.find(c => c.status === 'open')!;
  await engine.answer(open.id, 'no');
  assert.match(await chat.say('잘 되고 있어?', 'ko'), /지금까지 질문/);
});

test('the chat has no tool that says yes or changes a setting', { skip: !on }, async () => {
  assert.deepEqual(await chat.run('say_yes', { card: 1 }), { error: 'unknown tool' });
  const was = engine.settings.questionsPerDay;
  await chat.run('propose_settings', { questionsPerDay: was + 1 });
  assert.equal(engine.settings.questionsPerDay, was, 'a draft changes nothing');
  chat.decideProposal(chat.proposals[chat.proposals.length - 1].id, true);
  assert.equal(engine.settings.questionsPerDay, was + 1, 'applied by the person');
});

test('the page cannot be framed, and other names for this computer are refused', opt, async () => {
  const server = await serve(engine, chat, { port: 8799, onLang: () => undefined });
  const get = (headers: Record<string, string>, method = 'GET', path = method === 'GET' ? '/api/state' : '/api/pause') => new Promise<{ status: number; headers: any }>((ok, no) => {
    const r = request({ host: '127.0.0.1', port: 8799, path, method, headers }, res => { res.resume(); ok({ status: res.statusCode!, headers: res.headers }); });
    r.on('error', no);
    r.end(method === 'GET' ? undefined : '{}');
  });
  try {
    const good = await get({ host: '127.0.0.1:8799' });
    assert.equal(good.status, 200);
    assert.equal(good.headers['x-frame-options'], 'DENY');
    assert.equal((await get({ host: 'evil.example:8799' })).status, 403);
    for (const path of ['//', '/\\', '/%', '/%00', '/../../package.json', '/..%2f..%2fpackage.json']) assert.ok((await get({ host: '127.0.0.1:8799' }, 'GET', path)).status >= 400, path);
    assert.equal((await get({ host: '127.0.0.1:8799' })).status, 200, 'still there after odd addresses');
    assert.equal((await get({ host: '127.0.0.1:8799', origin: 'https://evil.example' }, 'POST')).status, 403);
    assert.equal((await get({ host: '127.0.0.1:8799', origin: 'http://127.0.0.1:8799' }, 'POST')).status, 200);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
