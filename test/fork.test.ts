// The whole loop on a private fork of HSK Chain mainnet. Needs Foundry's anvil and the public RPC:
//   JAMKKAN_FORK=1 node --test test/fork.test.ts
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeEventLog } from 'viem';
import { deskAbi } from '../src/abi.ts';
import { factsHash } from '../src/chain.ts';
import { Engine } from '../src/engine.ts';
import { Chat } from '../src/llm.ts';
import { startFork } from '../src/fork.ts';
import type { Fork } from '../src/fork.ts';

const on = process.env.JAMKKAN_FORK === '1';
let fork: Fork;
let engine: Engine;
let chat: Chat;

before(async () => {
  if (!on) return;
  fork = await startFork({ port: 8755 });
  engine = new Engine(fork);
  engine.paused = true;         // the tests press the buttons
  chat = new Chat(engine, null);
  await engine.refreshMarket();
  await engine.refreshMoney();
}, { timeout: 120_000 });
after(() => { if (on) fork.stop(); });

const hold = async (asset: 'WHSK' | 'WETH' | 'WBTC', side: 'buy' | 'sell', minutes = 60) =>
  await chat.run('open_hold', { asset, side, size_usdt: 100, minutes }) as any;
const card = (id: number) => engine.cards.find(c => c.id === id)!;

test('a held price survives somebody else trading, and yes costs one signature', { skip: !on, timeout: 120_000 }, async () => {
  const wallet = { ...engine.wallet };
  const { card: id } = await hold('WETH', 'buy');
  const c = card(id);
  assert.equal(c.status, 'open');
  await fork.trade('WETH', 'buy', 1200);
  await fork.jump(40 * 60);
  const done = await engine.answer(id, 'yes');
  assert.equal(done.status, 'taken');
  assert.ok(done.savedUsdt! > 2, `saved ${done.savedUsdt}`);
  assert.ok(Math.abs(wallet.USDT - engine.wallet.USDT - 100) < 1e-6, 'paid exactly the held price');
  assert.ok(Math.abs(engine.wallet.WETH - wallet.WETH - c.receive) < 1e-9, 'received exactly what was on hold');
  assert.ok(done.feePaid! < c.fee, 'only the minutes used');
  const receipt = await fork.client.getTransactionReceipt({ hash: c.openTx! });
  const opened = receipt.logs.map(l => { try { return decodeEventLog({ abi: deskAbi, data: l.data, topics: l.topics }) as any; } catch { return null; } }).find(e => e?.eventName === 'Opened');
  assert.equal(opened.args.reason, factsHash(c.facts), 'the facts on the card hash to what is on chain');
});

test('no, and no answer, cost the fee and nothing else', { skip: !on, timeout: 120_000 }, async () => {
  const wallet = { ...engine.wallet };
  const first = await hold('WBTC', 'buy');
  const no = await engine.answer(first.card, 'no');
  assert.equal(no.status, 'letGo');
  const second = await hold('WBTC', 'buy', 30);
  await fork.jump(31 * 60);
  engine.settings = { ...engine.settings, autoCashOut: false };
  await engine.tick();
  assert.equal(card(second.card).status, 'letGo');
  assert.ok(Math.abs(card(second.card).feePaid! - card(second.card).fee) < 1e-9, 'the full fee');
  assert.deepEqual(engine.wallet, wallet, 'the wallet did not move');
});

test('nobody answers but the price moved: the gain goes to the purse', { skip: !on, timeout: 120_000 }, async () => {
  engine.settings = { ...engine.settings, autoCashOut: true, minGainUsdt: 0.1 };
  const { card: id } = await hold('WBTC', 'buy', 30);
  const purse = engine.purse.balance;
  await fork.trade('WBTC', 'buy', 1200);
  await fork.jump(28.8 * 60);
  await engine.tick();
  assert.equal(card(id).status, 'cashedOut');
  assert.ok(card(id).gain! > 1, `gain ${card(id).gain}`);
  assert.ok(engine.purse.balance > purse + 1);
});

test('the agent key cannot take, forge, or empty the purse', { skip: !on, timeout: 120_000 }, async () => {
  const { card: id } = await hold('WHSK', 'sell');
  const c = card(id);
  assert.equal(await fork.tryCall('agent', 'take', [BigInt(c.holdId!)]), 'NotTrader');
  assert.equal(await fork.tryCall('agent', 'withdrawPurse', [1_000_000n]), 'PurseTooSmall');
  assert.equal(await fork.tryCall('agent', 'withdraw', ['0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029', 1n]), 'NotOwner');
  assert.equal(await fork.tryCall('other', 'letGo', [BigInt(c.holdId!)]), 'NotAllowed');
  await engine.answer(id, 'yes');
  assert.equal(card(id).status, 'taken', 'a sell hold is taken the same way');
});

test('without a model key the chat still holds a price on plain words', { skip: !on, timeout: 120_000 }, async () => {
  // the pool is far above the exchanges after the first test: buying there is refused in words, selling is held
  assert.match(await chat.say('Hold 50 USDT of ETH for 1 hour', 'en'), /worse than the exchanges.*above your limit/);
  const answer = await chat.say('Hold 50 USDT of ETH to sell for 1 hour', 'en');
  assert.match(answer, /^Held: pay 0\.0\d+ WETH, receive \d+\.\d\d USDT, for 60 minutes\. The most it can cost you is 0\.\d+ USDT\.$/);
  const open = engine.cards.find(c => c.status === 'open')!;
  await engine.answer(open.id, 'no');
  assert.match(await chat.say('잘 되고 있어?', 'ko'), /지금까지 질문/);
});

test('the chat has no tool that says yes or changes a setting', { skip: !on }, async () => {
  assert.deepEqual(await chat.run('say_yes', { card: 1 }), { error: 'unknown tool' });
  const before = engine.settings.questionsPerDay;
  await chat.run('propose_settings', { questionsPerDay: before + 1 });
  assert.equal(engine.settings.questionsPerDay, before, 'a draft changes nothing');
  chat.decideProposal(chat.proposals[chat.proposals.length - 1].id, true);
  assert.equal(engine.settings.questionsPerDay, before + 1, 'applied by the person');
});
