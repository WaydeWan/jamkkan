import { clients, readMarkets, workingRpc } from './chain.ts';
import { ASSETS, SIDES } from './config.ts';
import { Engine } from './engine.ts';
import { readReferences, readVols } from './feeds.ts';
import { startFork } from './fork.ts';
import { Chat, cardWriter, loadLlm } from './llm.ts';
import type { Lang } from './llm.ts';
import { SEOUL, expectedDelay } from './person.ts';
import { decide } from './pricing.ts';
import { serve } from './server.ts';
import { DEFAULTS } from './settings.ts';

const mode = process.argv[2] ?? 'demo';
const flag = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };

if (mode === 'watch') {
  // read only, on mainnet: what would the agent do right now?
  const client = clients((await workingRpc()).url);
  const size = Number(flag('size') ?? DEFAULTS.sizeUsdt);
  const refs = await readReferences();
  const [market, vols] = [await readMarkets(client, size, refs), await readVols()];
  const expectedMin = expectedDelay(Date.now(), SEOUL, []);
  console.log(`HSK Chain mainnet, ${new Date().toISOString()}, ${size} USDT orders, answer expected in ${expectedMin.toFixed(0)} min (a person in Seoul)\n`);
  for (const asset of ASSETS) {
    const row = market.find(r => r.asset === asset)!;
    if (!row.ref || row.buyPrice === null) { console.log(`${asset}: no price`); continue; }
    console.log(`${asset}: exchanges ${row.ref.mid.toFixed(4)} (${row.ref.sources}), pool buys at ${row.buyPrice.toFixed(4)}, sells at ${row.sellPrice!.toFixed(4)}`);
    for (const side of SIDES) {
      const edgeBps = (side === 'buy' ? row.buyEdge : row.sellEdge)!;
      const d = decide({ asset, side, sizeUsdt: size, edgeBps, minEdgeBps: DEFAULTS.minEdgeBps, expectedMin, maxWindowMin: 480, sigmaNow: vols[asset], allowed: true });
      console.log(`  ${side.padEnd(4)} ${edgeBps.toFixed(0).padStart(5)} bps against the exchanges -> ${d.choice}`
        + (d.price ? ` (hold ${d.price.windowMin} min, ${d.price.ratePerHour.toFixed(1)} bps/h; expected fee ${d.expectedFeeBps!.toFixed(1)} bps, waiting cost ${d.wait?.mean.toFixed(1)} bps, 1 in 20 ${d.wait?.p95.toFixed(0)})` : ''));
    }
  }
  process.exit(0);
}

const port = Number(flag('port') ?? process.env.PORT ?? 8801);
console.log('Starting a private fork of HSK Chain mainnet (needs Foundry\'s anvil) ...');
const fork = await startFork({ port: Number(flag('anvil') ?? 8745) });
// a person in Seoul sleeps at night: --ahead 5 starts the fork's clock five hours ahead
const ahead = Number(flag('ahead') ?? 0);
if (ahead > 0) await fork.jump(ahead * 3600);
const engine = new Engine(fork);
const llm = loadLlm();
let lang: Lang = 'en';
if (llm) engine.writer = cardWriter(llm, () => lang);
const chat = new Chat(engine, llm);
engine.paused = process.argv.includes('--paused');
await serve(engine, chat, { port, onLang: l => { if (l === 'en' || l === 'ko' || l === 'zh') lang = l; } });
await engine.start();
console.log(`Jamkkan is running: http://127.0.0.1:${port}\n  fork of block ${fork.startBlock}, desk ${fork.desk}\n  language model: ${llm ? llm.model : 'none (built-in rules)'}`);
const stop = () => { engine.stop(); fork.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
