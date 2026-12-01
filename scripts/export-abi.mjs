// Copies the compiled contract into src/abi so that the demo runs without Foundry's build output.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const artifact = JSON.parse(readFileSync(new URL('../contracts/out/HoldDesk.sol/HoldDesk.json', import.meta.url), 'utf8'));
mkdirSync(new URL('../src/abi/', import.meta.url), { recursive: true });
writeFileSync(new URL('../src/abi/HoldDesk.json', import.meta.url),
  JSON.stringify({ abi: artifact.abi, bytecode: artifact.bytecode.object }));
console.log('src/abi/HoldDesk.json written');
