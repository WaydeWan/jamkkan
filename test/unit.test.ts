import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeAbiParameters, hashTypedData, keccak256, toHex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { canonical, factsHash, quoteTypedData, takeTypedData } from '../src/chain.ts';
import { ASSETS, MARKETS, PERMIT2, SIDES, USDT } from '../src/config.ts';
import { hourlyVol, parseTicker, reference } from '../src/feeds.ts';
import { SEOUL, awakeDelay, expectedDelay, localMinutes, quietIn, quietLeft } from '../src/person.ts';
import { MIN_SHARE, decide, feeRate, priceHold, stats, waitCost, windowFor } from '../src/pricing.ts';
import { DEFAULTS, applySettings } from '../src/settings.ts';

const at = (iso: string) => Date.parse(iso);
const DESK = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const;

// ---------------------------------------------------------------- feeds

test('tickers from five exchanges are parsed and bad ones refused', () => {
  assert.deepEqual(parseTicker('binance', { bidPrice: '10', askPrice: '10.2' }), { bid: 10, ask: 10.2 });
  assert.deepEqual(parseTicker('gate', [{ highest_bid: '10', lowest_ask: '10.2' }]), { bid: 10, ask: 10.2 });
  assert.deepEqual(parseTicker('hashkey', [{ b: '10', a: '10.2' }]), { bid: 10, ask: 10.2 });
  assert.deepEqual(parseTicker('kucoin', { data: { bestBid: '10', bestAsk: '10.2' } }), { bid: 10, ask: 10.2 });
  assert.throws(() => parseTicker('mexc', { bidPrice: '10', askPrice: '9' }));
  assert.throws(() => parseTicker('mexc', { bidPrice: '0', askPrice: '9' }));
});

test('the reference is a median of at least two sane quotes', () => {
  assert.equal(reference([{ bid: 100, ask: 100 }], 0), null);
  assert.equal(reference([{ bid: 100, ask: 100 }, { bid: 90, ask: 110 }], 0), null, 'a wide quote does not count');
  const r = reference([{ bid: 100, ask: 100 }, { bid: 101, ask: 101 }, { bid: 105, ask: 105 }], 7)!;
  assert.equal(r.mid, 101);
  assert.equal(r.sources, 3);
  assert.ok(Math.abs(r.spreadBps - 5 / 101 * 1e4) < 1e-9);
});

test('volatility is per square-root hour', () => {
  assert.equal(hourlyVol([1, 2, 3]), null);
  const closes = Array.from({ length: 289 }, (_, i) => i % 2 ? 100 : 100.1);
  const v = hourlyVol(closes)!;
  assert.ok(Math.abs(v - 10 * Math.sqrt(12)) < 0.1, String(v));
});

// ---------------------------------------------------------------- person

test('quiet hours in Seoul', () => {
  assert.equal(localMinutes(at('2026-12-01T15:00:00Z'), SEOUL), 0);
  assert.equal(quietLeft(at('2026-12-01T15:00:00Z'), SEOUL), 450);
  assert.equal(quietLeft(at('2026-12-01T22:29:00Z'), SEOUL), 1);
  assert.equal(quietLeft(at('2026-12-01T22:30:00Z'), SEOUL), 0);
  assert.equal(quietIn(at('2026-12-01T14:00:00Z'), SEOUL), 60);
  const over = { utcOffsetMin: 0, quietFrom: 1380, quietTo: 420 };
  assert.equal(quietLeft(at('2026-12-01T23:30:00Z'), over), 450, 'across midnight');
  assert.equal(quietLeft(at('2026-12-01T12:00:00Z'), over), 0);
  assert.equal(quietIn(at('2026-12-01T12:00:00Z'), { utcOffsetMin: 0, quietFrom: 0, quietTo: 0 }), Infinity);
});

test('the expected answer follows the clock and the last answers', () => {
  assert.equal(awakeDelay([]), 33);
  assert.equal(awakeDelay([2, 4, 6]), 4 * 1.65);
  const day = expectedDelay(at('2026-12-01T03:00:00Z'), SEOUL, []);
  assert.equal(day, 33);
  const night = expectedDelay(at('2026-12-01T17:00:00Z'), SEOUL, []);
  assert.equal(night, 450 - 120 + 33, 'asleep until 07:30, then the usual time');
  const late = expectedDelay(at('2026-12-01T14:50:00Z'), SEOUL, []);
  assert.equal(late, 480, 'would answer after bedtime: tomorrow, capped at eight hours');
});

// ---------------------------------------------------------------- pricing

test('the statistics file covers every market and horizon', () => {
  for (const a of ASSETS) for (const s of SIDES) {
    const m = stats.markets[`${a}:${s}`];
    assert.ok(m && m.samples > 100 && m.sigmaPerHour > 0 && m.lossPerHour !== null);
    for (const h of stats.horizons) assert.ok(Number.isFinite(m.wait[String(h)].mean));
  }
});

test('the fee grows with time and volatility and never falls under the floor', () => {
  const calm = priceHold('WETH', 'buy', 100, 60, 100, 10);
  const wild = priceHold('WETH', 'buy', 100, 60, 100, 400);
  assert.ok(wild.feeUsdt > calm.feeUsdt * 2);
  assert.ok(priceHold('WETH', 'buy', 100, 120, 100, 10).feeUsdt > calm.feeUsdt);
  for (const a of ASSETS) for (const s of SIDES) assert.ok(feeRate(a, s, 100, null) >= stats.floorBpsPerHour);
  assert.ok(Math.abs(calm.minFeeUsdt - Math.max(0.01, calm.feeUsdt * MIN_SHARE)) < 1e-12);
});

test('an order worse than the exchange pays the difference, so it is no free option', () => {
  const good = priceHold('WETH', 'buy', 100, 60, 100, null);
  const bad = priceHold('WETH', 'buy', 100, 60, -150, null);
  assert.ok(bad.feeBps >= 150 + good.feeBps);
});

test('windows cover about twice the expected answer', () => {
  assert.equal(windowFor(10, 480), 30);
  assert.equal(windowFor(33, 480), 120);
  assert.equal(windowFor(200, 480), 480);
  assert.equal(windowFor(33, 60), 60, 'not longer than the person allows');
});

test('hold, just ask, or leave it', () => {
  const base = { asset: 'WETH', side: 'sell', sizeUsdt: 100, minEdgeBps: 20, maxWindowMin: 480, sigmaNow: null, allowed: true } as const;
  assert.equal(decide({ ...base, edgeBps: 10, expectedMin: 33 }).why, 'no-edge');
  assert.equal(decide({ ...base, edgeBps: 100, expectedMin: 33, allowed: false }).why, 'not-allowed');
  const held = decide({ ...base, edgeBps: 100, expectedMin: 240 });
  assert.equal(held.choice, 'hold');
  assert.ok(held.wait!.weighted > held.expectedFeeBps!);
  // a market where waiting costs nothing is not worth a fee
  const quiet = structuredClone(stats);
  for (const h of quiet.horizons) quiet.markets['WETH:sell'].wait[String(h)] = { mean: 0, p95: 0, gone: 0 };
  assert.equal(decide({ ...base, edgeBps: 100, expectedMin: 240 }, quiet).choice, 'ask');
  assert.equal(waitCost('WETH', 'sell', 200)!.horizonMin, 240);
});

// ---------------------------------------------------------------- settings

test('settings are checked and unknown keys refused', () => {
  const s = applySettings(DEFAULTS, { assets: ['WBTC', 'WETH'], questionsPerDay: 5, quietFrom: 60 });
  assert.deepEqual(s.assets, ['WETH', 'WBTC']);
  assert.equal(s.questionsPerDay, 5);
  assert.equal(s.clock.quietFrom, 60);
  assert.equal(DEFAULTS.clock.quietFrom, 0, 'the old settings are untouched');
  for (const bad of [{ assets: [] }, { assets: ['DOGE'] }, { sizeUsdt: 5 }, { sizeUsdt: NaN }, { maxWindowMin: 45 }, { autoCashOut: 'yes' }, { sides: 'long' }, { agentKey: 'x' }, { feeBudgetPerDay: -1 }]) {
    assert.throws(() => applySettings(DEFAULTS, bad as never), JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- signed messages

test('the quote hash is what the contract computes', () => {
  const q = { trader: DESK, asset: MARKETS.WETH.token, buy: true, amountIn: 100n, minOut: 1n, fee: 3n, minFee: 1n, window: 60, deadline: 9, salt: keccak256('0x01') };
  const domain = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }], [
    keccak256(toHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')), keccak256(toHex('Jamkkan')), keccak256(toHex('1')), 177n, DESK]));
  const struct = keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address' }, { type: 'address' }, { type: 'bool' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'uint96' }, { type: 'uint96' }, { type: 'uint32' }, { type: 'uint40' }, { type: 'bytes32' }],
    [keccak256(toHex('Quote(address trader,address asset,bool buy,uint128 amountIn,uint128 minOut,uint96 fee,uint96 minFee,uint32 window,uint40 deadline,bytes32 salt)')),
      q.trader, q.asset, q.buy, q.amountIn, q.minOut, q.fee, q.minFee, q.window, q.deadline, q.salt]));
  assert.equal(hashTypedData(quoteTypedData(DESK, q)), keccak256(`0x1901${domain.slice(2)}${struct.slice(2)}`));
});

test('yes is bound to one hold, one price and one delivery', async () => {
  const person = privateKeyToAccount(generatePrivateKey());
  const r = { holdId: 1n, tokenIn: USDT, price: 100n, tokenOut: MARKETS.WETH.token, held: 5n, desk: DESK, nonce: 1n, deadline: 10n };
  const data = takeTypedData(r);
  assert.equal(data.domain.verifyingContract, PERMIT2);
  const base = hashTypedData(data);
  for (const change of [{ holdId: 2n }, { price: 101n }, { held: 4n }, { tokenOut: USDT }, { desk: PERMIT2 }, { nonce: 2n }, { deadline: 11n }]) {
    assert.notEqual(hashTypedData(takeTypedData({ ...r, ...change })), base, Object.keys(change)[0]);
  }
  assert.equal((await person.signTypedData(data)).length, 132);
});

test('the facts hash does not depend on key order', () => {
  assert.equal(canonical({ b: 1, a: [2, { d: null, c: 'x' }] }), '{"a":[2,{"c":"x","d":null}],"b":1}');
  assert.equal(factsHash({ a: 1, b: 2 }), factsHash({ b: 2, a: 1 }));
  assert.notEqual(factsHash({ a: 1 }), factsHash({ a: 2 }));
});
