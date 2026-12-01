// A private copy of HSK Chain mainnet on this computer (anvil fork): real pools, real tokens, real Permit2,
// made-up balances, keys that exist only while the process runs. Nothing here touches the real chain.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { encodeAbiParameters, keccak256, maxUint256, pad, toHex } from 'viem';
import type { Address, Hex, PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { PrivateKeyAccount } from 'viem/accounts';
import { deskAbi, deskBytecode, erc20Abi, routerAbi } from './abi.ts';
import { clients, fromUnits, fromUsdt, units, usdt, wallet } from './chain.ts';
import { ASSETS, FACTORY, HSK_RPC, MARKETS, PERMIT2, POOL_FEE, USDT, hskChain } from './config.ts';
import type { Asset, Side } from './config.ts';

const ROUTER: Address = '0x56d15cF00b5D853D6eE4CbB1463E6DAD2899fBf5';

export function anvilPath(): string {
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  return existsSync(local) ? local : 'anvil';
}

export interface Fork {
  rpc: string;
  client: PublicClient;
  desk: Address;
  accounts: Record<'writer' | 'quoter' | 'agent' | 'person' | 'other' | 'keeper', PrivateKeyAccount>;
  startBlock: number;
  stop(): void;
  now(): number;
  jump(seconds: number): Promise<void>;
  trade(asset: Asset, side: Side, usdtSize: number): Promise<Hex>;
  send(from: keyof Fork['accounts'], functionName: string, args: readonly unknown[]): Promise<Hex>;
  /** runs the call without sending it and returns the revert reason, or null when it would work */
  tryCall(from: keyof Fork['accounts'], functionName: string, args: readonly unknown[]): Promise<string | null>;
}

async function rpcCall(url: string, method: string, params: unknown[]): Promise<any> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await r.json() as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

export async function startFork({ port = 8745, log = false }: { port?: number; log?: boolean } = {}): Promise<Fork> {
  const rpc = `http://127.0.0.1:${port}`;
  // stay a few blocks behind the head so that the remote node can serve the state
  const head = Number(BigInt(await rpcCall(HSK_RPC, 'eth_blockNumber', [])));
  const startBlock = head - 5;
  const child: ChildProcess = spawn(anvilPath(), ['--fork-url', HSK_RPC, '--fork-block-number', String(startBlock), '--chain-id', String(hskChain.id),
    '--port', String(port), '--no-cors', '--silent', '--no-rate-limit', '--retries', '8', '--timeout', '60000'], { stdio: log ? 'inherit' : 'ignore' });
  let dead: string | null = null;
  child.on('error', e => { dead = e.message; });
  child.on('exit', code => { dead ??= `anvil exited with ${code}`; });
  for (let i = 0; ; i++) {
    if (dead) throw new Error(`Could not start anvil (Foundry): ${dead}`);
    try { await rpcCall(rpc, 'eth_chainId', []); break; } catch { if (i > 120) throw new Error('anvil did not start'); }
    await new Promise(r => setTimeout(r, 250));
  }
  const client = clients(rpc);
  const accounts = Object.fromEntries((['writer', 'quoter', 'agent', 'person', 'other', 'keeper'] as const)
    .map(n => [n, privateKeyToAccount(generatePrivateKey())])) as Fork['accounts'];
  await Promise.all(Object.values(accounts).map(a => rpcCall(rpc, 'anvil_setBalance', [a.address, toHex(10n ** 22n)])));

  const balance = (token: Address, who: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  const slots = new Map<Address, number>();
  async function deal(token: Address, who: Address, amount: bigint) {
    const tryOrder = slots.has(token) ? [slots.get(token)!] : Array.from({ length: 64 }, (_, i) => i);
    for (const slot of tryOrder) {
      const key = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [who, BigInt(slot)]));
      const old = await client.getStorageAt({ address: token, slot: key });
      await rpcCall(rpc, 'anvil_setStorageAt', [token, key, pad(toHex(amount), { size: 32 })]);
      if (await balance(token, who) === amount) { slots.set(token, slot); return; }
      await rpcCall(rpc, 'anvil_setStorageAt', [token, key, old ?? pad('0x0', { size: 32 })]);
    }
    throw new Error(`no balance slot found for ${token}`);
  }

  const lines = new Map<Address, Promise<unknown>>();
  /** One transaction at a time per key, so that two never use the same nonce. */
  function tx(account: PrivateKeyAccount, address: Address, abi: any, functionName: string, args: readonly unknown[]): Promise<Hex> {
    const run = (lines.get(account.address) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const hash = await wallet(rpc, account).writeContract({ address, abi, functionName, args, account, chain: hskChain } as never);
      const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval: 100 });
      if (receipt.status !== 'success') throw new Error(`${functionName} reverted`);
      return hash;
    });
    lines.set(account.address, run);
    return run;
  }

  // the writer deploys a desk and funds it
  const hash = await wallet(rpc, accounts.writer).deployContract({
    abi: deskAbi, bytecode: deskBytecode, account: accounts.writer, chain: hskChain,
    args: [USDT, PERMIT2, FACTORY, accounts.quoter.address, {
      maxHoldUsdt: usdt(1000), maxOpenUsdt: usdt(5000), maxDailyUsdt: usdt(10_000), maxTraderDailyUsdt: usdt(5_000), minWindow: 300, maxWindow: 8 * 3600,
      minFeeBpsPerHour: 1, minKeptBps: 1, maxHoldsPerTrader: 6,
    }],
  } as never);
  const desk = (await client.waitForTransactionReceipt({ hash, pollingInterval: 100 })).contractAddress!;
  for (const asset of ASSETS) {
    await tx(accounts.writer, desk, deskAbi, 'setMarket', [MARKETS[asset].token, true, 420, 300, 500]);
  }
  await deal(USDT, desk, usdt(5000));
  const { person, other } = accounts;
  await deal(USDT, person.address, usdt(1200));
  await deal(USDT, other.address, usdt(400_000));
  for (const asset of ASSETS) {
    const mid = await assetPrice(asset);
    await deal(MARKETS[asset].token, desk, units(asset, 1200 / mid));
    await deal(MARKETS[asset].token, person.address, units(asset, 400 / mid));
    await deal(MARKETS[asset].token, other.address, units(asset, 60_000 / mid));
  }
  async function assetPrice(asset: Asset): Promise<number> {
    const { quoteOut } = await import('./chain.ts');
    const out = await quoteOut(client, asset, 'buy', usdt(50));
    return 50 / fromUnits(asset, out);
  }
  // the person: one approval to Permit2, a small purse for asking, a key for the agent with limits
  for (const token of [USDT, ...ASSETS.map(a => MARKETS[a].token)]) {
    await tx(person, token, erc20Abi, 'approve', [PERMIT2, maxUint256]);
    await tx(other, token, erc20Abi, 'approve', [ROUTER, maxUint256]);
  }
  await tx(person, USDT, erc20Abi, 'approve', [desk, usdt(20)]);
  await tx(person, desk, deskAbi, 'fundPurse', [person.address, usdt(20)]);
  const until = Math.floor(Date.now() / 1000) + 30 * 86400;
  await tx(person, desk, deskAbi, 'setAgent', [accounts.agent.address, until, usdt(1.5), usdt(5), usdt(500)]);

  let offset = 0;
  const syncTime = async () => {
    const block = await client.getBlock({ blockTag: 'latest' });
    offset = Number(block.timestamp) - Date.now() / 1000;
  };
  await rpcCall(rpc, 'evm_mine', []);
  await syncTime();

  return {
    rpc, client, desk, accounts, startBlock,
    stop: () => { child.kill(); },
    now: () => Date.now() / 1000 + offset,
    async jump(seconds) {
      await rpcCall(rpc, 'evm_increaseTime', [Math.round(seconds)]);
      await rpcCall(rpc, 'evm_mine', []);
      await syncTime();
    },
    async trade(asset, side, usdtSize) {
      const { token } = MARKETS[asset];
      const [tokenIn, tokenOut] = side === 'buy' ? [USDT, token] : [token, USDT];
      const amountIn = side === 'buy' ? usdt(usdtSize) : units(asset, usdtSize / await assetPrice(asset));
      return tx(other, ROUTER, routerAbi, 'exactInputSingle', [{
        tokenIn, tokenOut, fee: POOL_FEE, recipient: other.address, deadline: BigInt(Math.floor(Date.now() / 1000 + offset) + 3600), amountIn,
        amountOutMinimum: 0n, sqrtPriceLimitX96: 0n,
      }]);
    },
    send: (from, functionName, args) => tx(accounts[from], desk, deskAbi, functionName, args),
    async tryCall(from, functionName, args) {
      try {
        await client.simulateContract({ address: desk, abi: deskAbi, functionName, args, account: accounts[from].address } as never);
        return null;
      } catch (error) {
        const text = (error as { shortMessage?: string; message: string }).shortMessage ?? (error as Error).message;
        const message = (error as Error).message;
        // errors of Permit2 are not in the desk's ABI
        if (message.includes('0x815e1d64')) return 'InvalidSigner (Permit2)';
        if (message.includes('0x756688fe')) return 'InvalidNonce (Permit2)';
        const name = /Error: (\w+)\(/.exec(message)?.[1] ?? /reverted with the following reason:\s*(\S+)/.exec(text)?.[1];
        return name ?? text.slice(0, 120);
      }
    },
  };
}

export async function balances(fork: Fork, who: Address) {
  const read = (token: Address) => fork.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  const [u, ...rest] = await Promise.all([read(USDT), ...ASSETS.map(a => read(MARKETS[a].token))]);
  return { USDT: fromUsdt(u), ...Object.fromEntries(ASSETS.map((a, i) => [a, fromUnits(a, rest[i])])) } as Record<'USDT' | Asset, number>;
}
