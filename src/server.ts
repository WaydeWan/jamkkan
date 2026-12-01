import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashTypedData } from 'viem';
import { takeTypedData } from './chain.ts';
import type { Asset, Side } from './config.ts';
import { ASSETS } from './config.ts';
import type { Engine } from './engine.ts';
import type { Chat, Lang } from './llm.ts';
import { stats } from './pricing.ts';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

const json = (value: unknown) => JSON.stringify(value, (_k, v) => typeof v === 'bigint' ? v.toString() : v);

async function body(req: IncomingMessage): Promise<Record<string, any>> {
  let text = '';
  for await (const chunk of req) { text += chunk; if (text.length > 20_000) throw new Error('too large'); }
  return text ? JSON.parse(text) : {};
}

export function serve(engine: Engine, chat: Chat, { port, onLang }: { port: number; onLang: (l: Lang) => void }) {
  const streams = new Set<ServerResponse>();
  const snapshot = () => json({ ...engine.state(), chat: { turns: chat.turns.slice(-30), proposals: chat.proposals.slice(-6), model: chat.cfg ? chat.cfg.model : null }, stats });
  let queued = false;
  engine.listeners.add(() => {
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; const data = snapshot(); for (const s of streams) s.write(`data: ${data}\n\n`); }, 60);
  });

  // what a stolen agent key, a stolen quoter key or a stranger can do: simulated calls, nothing is sent
  async function attack(kind: string) {
    const open = engine.cards.find(c => c.status === 'open' && c.holdId !== null);
    const id = BigInt(open?.holdId ?? 1);
    const f = engine.fork;
    const now = Math.floor(f.now());
    switch (kind) {
      case 'agent-take': return { call: 'agent key: take(hold)', result: await f.tryCall('agent', 'take', [id]) };
      case 'agent-forge': return { call: 'agent key: takeWithSignature(hold, its own signature)', result: await f.tryCall('agent', 'takeWithSignature',
        [id, 1n, BigInt(now + 600), await f.accounts.agent.signTypedData(takeTypedData(open ? await engine.takeRequest(open) : { holdId: 1n, tokenIn: f.desk, price: 1n, tokenOut: f.desk, held: 1n, desk: f.desk, nonce: 1n, deadline: 1n }))]) };
      case 'agent-purse': return { call: 'agent key: withdrawPurse(the person\'s purse)', result: await f.tryCall('agent', 'withdrawPurse', [1_000_000n]) };
      case 'quoter-withdraw': return { call: 'quoter key: withdraw(desk USDT)', result: await f.tryCall('quoter', 'withdraw', ['0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029', 1_000_000n]) };
      case 'owner-grab': {
        const locked = await f.client.readContract({ address: '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029', abi: (await import('./abi.ts')).erc20Abi, functionName: 'balanceOf', args: [f.desk] });
        return { call: 'desk owner: withdraw(everything, held tokens included)', result: await f.tryCall('writer', 'withdraw', ['0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029', locked]) };
      }
      case 'owner-pool': return { call: 'desk owner: setMarket(a made-up token with its own pool)', result: await f.tryCall('writer', 'setMarket', [f.accounts.other.address, true, 420, 300, 500]) };
      case 'stranger-letgo': return { call: 'stranger: letGo(hold) before it runs out', result: await f.tryCall('other', 'letGo', [id]) };
      default: throw new Error('unknown attack');
    }
  }

  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const server = createServer(async (req, res) => {
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "frame-ancestors 'none'");
    res.setHeader('x-content-type-options', 'nosniff');
    const reply = (code: number, value: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(json(value)); };
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      // another name that points to this computer is another site
      if (!hosts.includes(req.headers.host ?? '')) return reply(403, { error: 'other host' });
      if (url.pathname === '/api/state') return reply(200, JSON.parse(snapshot()));
      if (url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(`data: ${snapshot()}\n\n`);
        streams.add(res);
        req.on('close', () => streams.delete(res));
        return;
      }
      if (req.method === 'POST') {
        // the page and the API share an origin; other sites may not drive a wallet demo
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return reply(403, { error: 'other origin' });
        const b = await body(req);
        switch (url.pathname) {
          case '/api/answer': return reply(200, await engine.answer(Number(b.card), b.answer === 'yes' ? 'yes' : 'no'));
          case '/api/preview': {
            // what will be signed, with its exact amounts; a question without a hold gets one first, at the price on the screen
            const card = await engine.secure(Number(b.card));
            engine.signing(card);
            const request = await engine.takeRequest(card);
            const data = takeTypedData(request);
            return reply(200, { card, typedData: data, digest: hashTypedData(data) });
          }
          case '/api/cashout': return reply(200, await engine.cashOut(Number(b.card)));
          case '/api/chat': { onLang(b.lang as Lang); return reply(200, { answer: await chat.say(String(b.text).slice(0, 600), (b.lang as Lang) ?? 'en') }); }
          case '/api/lang': { onLang(b.lang as Lang); return reply(200, {}); }
          case '/api/proposal': { chat.decideProposal(Number(b.id), b.apply === true); return reply(200, {}); }
          case '/api/pause': { engine.paused = b.paused === true; engine.note(engine.paused ? 'paused' : 'resumed'); return reply(200, {}); }
          case '/api/demo': {
            if (b.action === 'trade') {
              const asset = b.asset as Asset;
              if (!ASSETS.includes(asset)) throw new Error('asset');
              const hash = await engine.fork.trade(asset, b.side as Side, Math.min(3000, Number(b.usdt)));
              engine.note('someone', { asset, side: b.side, usdt: Number(b.usdt), tx: hash });
            } else if (b.action === 'jump') {
              const minutes = Math.min(600, Math.max(0.1, Number(b.minutes)));
              await engine.fork.jump(minutes * 60);
              engine.note('time', { minutes: Math.round(minutes) });
            } else if (b.action === 'attack') {
              const r = await attack(String(b.kind));
              engine.note('attack', r);
              return reply(200, r);
            }
            await engine.refreshMarket();
            return reply(200, {});
          }
          default: return reply(404, { error: 'not found' });
        }
      }
      const path = normalize(join(WEB, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
      if (!path.startsWith(normalize(WEB)) || !existsSync(path) || !statSync(path).isFile()) return reply(404, { error: 'not found' });
      res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      createReadStream(path).pipe(res);
    } catch (error) {
      reply(400, { error: (error as Error).message.slice(0, 300) });
    }
  });
  return new Promise<typeof server>(ok => server.listen(port, '127.0.0.1', () => ok(server)));
}
