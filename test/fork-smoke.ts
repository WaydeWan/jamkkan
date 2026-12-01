// Manual check: node test/fork-smoke.ts  (starts a private fork, opens a hold, takes it by signature)
import { balances, startFork } from '../src/fork.ts';
import { factsHash, fromUnits, fromUsdt, quoteOut, quoteTypedData, randomSalt, readHold, readMarkets, readPurse, takeTypedData, usdt } from '../src/chain.ts';
import { readReferences, readVols } from '../src/feeds.ts';
import { MARKETS, USDT } from '../src/config.ts';

const t0 = Date.now();
const fork = await startFork({ port: 8749 });
console.log('fork up', Date.now() - t0, 'ms, desk', fork.desk, 'block', fork.startBlock);
const refs = await readReferences();
console.log(refs, await readVols());
console.log(await readMarkets(fork.client, 100, refs));
console.log(await balances(fork, fork.accounts.person.address), await balances(fork, fork.desk));
const asset = 'WETH' as const;
const amountIn = usdt(100);
const expected = await quoteOut(fork.client, asset, 'buy', amountIn);
const quote = {
  trader: fork.accounts.person.address, asset: MARKETS[asset].token, buy: true, amountIn, minOut: expected * 999n / 1000n, fee: usdt(0.2), minFee: usdt(0.02),
  window: 3600, deadline: Math.floor(fork.now()) + 120, salt: randomSalt(),
};
const sig = await fork.accounts.quoter.signTypedData(quoteTypedData(fork.desk, quote));
console.log('open', await fork.send('agent', 'open', [quote, sig, factsHash({ a: 1 })]));
const hold = await readHold(fork.client, fork.desk, 1n);
console.log(hold.status, fromUnits(asset, hold.held), expected === hold.held);
await fork.trade(asset, 'buy', 1500);
await fork.jump(2400);
const later = await quoteOut(fork.client, asset, 'buy', amountIn);
console.log('someone bought; now', fromUnits(asset, later), 'instead of', fromUnits(asset, hold.held));
const req = { holdId: 1n, tokenIn: USDT, price: hold.price, tokenOut: MARKETS[asset].token, held: hold.held, desk: fork.desk, nonce: 12345n, deadline: BigInt(Math.floor(fork.now()) + 600) };
const takeSig = await fork.accounts.person.signTypedData(takeTypedData(req));
console.log('agent takes:', await fork.tryCall('agent', 'take', [1n]));
console.log('agent withdraws purse:', await fork.tryCall('agent', 'withdrawPurse', [1n]));
console.log('take', await fork.send('agent', 'takeWithSignature', [1n, req.nonce, req.deadline, takeSig]));
console.log(await balances(fork, fork.accounts.person.address), 'purse', fromUsdt((await readPurse(fork.client, fork.desk, fork.accounts.person.address)).balance));
fork.stop();
console.log('total', Date.now() - t0, 'ms');
process.exit(0);
