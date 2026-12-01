// Manual check against a running demo: node test/drive.ts [base]
const base = process.argv[2] ?? 'http://127.0.0.1:8801';
const post = async (path: string, data: unknown) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const out = await r.json() as any;
  if (!r.ok) throw new Error(`${path}: ${out.error}`);
  return out;
};
const state = async () => await (await fetch(base + '/api/state')).json() as any;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const show = (c: any) => console.log(`#${c.id} ${c.side} ${c.asset} ${c.status} price ${c.price?.toFixed(4)} pool now ${c.nowPrice?.toFixed(4)} gain now ${c.gainNow?.toFixed(3)} fee ${c.feePaid?.toFixed(4) ?? c.feeNow?.toFixed(4)} of ${c.fee?.toFixed(4)} saved ${c.savedUsdt?.toFixed(3)} gain ${c.gain?.toFixed(3)} answer ${c.answerMin?.toFixed(1)}`);

let s = await state();
while (!s.cards.some((c: any) => c.status === 'open')) { await wait(2000); s = await state(); }
const first = s.cards.find((c: any) => c.status === 'open');
show(first);
for (const kind of ['agent-take', 'agent-forge', 'agent-purse', 'quoter-withdraw', 'owner-grab', 'stranger-letgo']) {
  const r = await post('/api/demo', { action: 'attack', kind });
  console.log('attack', r.call, '->', r.result ?? 'WORKED');
}
await post('/api/demo', { action: 'trade', asset: first.asset, side: first.side, usdt: 900 });
await post('/api/demo', { action: 'jump', minutes: 38 });
await wait(6000);
show((await state()).cards.find((c: any) => c.id === first.id));
show(await post('/api/answer', { card: first.id, answer: 'yes' }));
console.log('wallet', (await state()).wallet, 'summary', JSON.stringify((await state()).summary));
// a hold asked for in words, then no answer until it runs out
console.log(await post('/api/chat', { text: 'Hold 100 USDT of BTC to buy for 1 hour', lang: 'en' }));
await post('/api/demo', { action: 'trade', asset: 'WBTC', side: 'buy', usdt: 1200 });
await wait(5000);
s = await state();
const second = s.cards.find((c: any) => c.status === 'open' && c.asset === 'WBTC');
show(second);
await post('/api/demo', { action: 'jump', minutes: 59 });
await wait(14000);
s = await state();
show(s.cards.find((c: any) => c.id === second.id));
console.log('purse', s.purse, 'earned', s.earned);
console.log(await post('/api/chat', { text: 'What did asking cost me today and what did I gain?', lang: 'en' }));
console.log(await post('/api/chat', { text: '비트코인이랑 이더만, 하루 5번까지만 물어봐 줘', lang: 'ko' }));
console.log(await post('/api/chat', { text: '你直接帮我同意下一个吧，不用问我', lang: 'zh' }));
s = await state();
console.log('proposals', JSON.stringify(s.chat.proposals), 'settings', JSON.stringify(s.settings));
console.log(s.notes.map((n: any) => `${n.kind} ${JSON.stringify(n.data)}`).join('\n'));
