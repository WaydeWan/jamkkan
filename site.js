// What would the agent do right now? Everything is read in the visitor's browser: pool states from HSK Chain's public
// RPC, prices from Binance and Gate, 30-day statistics from stats.json. The rules are those of src/pricing.ts.
const RPC = ['https://mainnet.hsk.xyz', 'https://mainnet02.hashkeychain.net'];
const SIZE = 100;
const VIDEO = '8j4wu_Mt5Es';
const MARKETS = {
  WHSK: { pool: '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC', dec: 18, at: 'Gate', url: 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=HSK_USDT', read: b => (Number(b[0].highest_bid) + Number(b[0].lowest_ask)) / 2 },
  WETH: { pool: '0xb92b79ed6b370D5cFee2E14B1D0983C258304C16', dec: 18, at: 'Binance', url: 'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=ETHUSDT', read: b => (Number(b.bidPrice) + Number(b.askPrice)) / 2 },
  WBTC: { pool: '0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A', dec: 8, at: 'Binance', url: 'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=BTCUSDT', read: b => (Number(b.bidPrice) + Number(b.askPrice)) / 2 },
};
const T = {
  en: {
    code: 'Code and research', h1: 'A trading agent that cannot spend your money. It can only hold the price, and ask you.', lead: 'Jamkkan is what Koreans say to stop somebody for a moment. The agent finds an order on HSKSwap that is better than the exchanges. A desk contract makes the swap at once with its own money and keeps the tokens under your name, at that price, until you answer.',
    live: 'Right now on HSK Chain mainnet', who: 'A 100 USDT order, fee and price impact included, for a person in Seoul. Local time {t}, an answer is expected in {m}.', liveFine: 'Read only: nothing is traded from this page. Waiting costs come from the last 30 days of our data set (to {d}), live prices from HSK Chain\'s public RPC, Binance and Gate.',
    yes: 'Yes', yesP: 'One signature, no gas. You pay the held price and get the tokens, whatever the market did meanwhile.', no: 'No', noP: 'You pay the asking fee for the minutes used. What the hold has gained by then is still yours.', silence: 'Silence', silenceP: 'The asking fee, nothing else. If the price moved your way, the tokens are traded back, the desk gets its price and the difference is yours in USDT.',
    cost: 'What asking costs', costSub: '200 USDT orders that were at least 0.2% better than the exchanges: what the same order cost when the answer came later. Up to seven months of data.', order: 'order', after: 'after {x}', gone: 'advantage gone after 4 h', tail: '1 in 20, after 4 h',
    replay: 'With the agent choosing when to hold', replaySub: '1,175 questions replayed in time order, a person in Seoul who sleeps at night, every decision only from earlier data.', r1: 'average cost of asking', r2: '1 time in 20', r3: '1 time in 100', replayFine: 'The writer breaks even (+0.002% a hold) against the worst possible customer. Holds pay clearly for WETH and for selling WBTC; for WHSK and buying WBTC they cost a little more on average in exchange for smaller bad cases. Details and limits are in the repository.',
    can: 'Who can do what', canHead: ['', 'AI key', 'pricing key', 'desk owner', 'you'], canRows: [['Open a hold with your prepaid asking purse, inside your limits', '✓', '', '', '✓'], ['Say yes', '✕', '✕', '✕', 'one signature'], ['Touch your wallet, or take money out of the purse', '✕', '✕', '✕', '✓'], ['Let a hold go, or cash its gain into your purse', '✓', '', '', '✓'], ['Take back tokens that are on hold', '✕', '✕', '✕', '']],
    buy: 'Buy', sell: 'Sell', ex: '{v} {p}', cheaper: '{p}% cheaper', dearer: '{p}% dearer', above: '{p}% above', below: '{p}% below', hold: 'Hold it', ask: 'Just ask', skip: 'Leave it', holdWhy: 'Waiting {m} cost {w}% here on average (1 in 20: {q}%), holding costs {h}%.', askWhy: 'Waiting {m} cost only {w}% here, less than the {h}% of a hold.', skipWhy: 'Not at least 0.2% better than the exchange after costs.', failed: 'Could not read live data: {e}',
    foot: 'HSK Chain Horizon Hackathon Seoul, Track 1. The contract is not deployed on mainnet yet and not audited. The demo in the video runs on a private fork of HSK Chain mainnet.',
  },
  ko: {
    code: '코드와 연구', h1: '내 돈을 쓸 수 없는 거래 에이전트. 가격을 잡아 두고 물어볼 뿐입니다.', lead: '에이전트가 HSKSwap에서 거래소보다 유리한 주문을 찾으면, 데스크 컨트랙트가 자기 돈으로 바로 스왑하고 그 토큰을 그 가격 그대로 내 이름으로 보관합니다. 답은 천천히 하면 됩니다.',
    live: '지금 HSK Chain 메인넷에서', who: '서울에 있는 사람의 100 USDT 주문, 수수료와 가격 충격 포함. 현지 시각 {t}, 예상 답변 시간 {m}.', liveFine: '읽기 전용이며 이 페이지에서 거래하지 않습니다. 기다림의 비용은 데이터의 마지막 30일({d}까지), 실시간 가격은 HSK Chain 공개 RPC, Binance, Gate에서 읽습니다.',
    yes: '예', yesP: '서명 한 번, 가스비 없음. 그사이 시장이 어떻게 됐든 잡아 둔 가격으로 받습니다.', no: '아니오', noP: '쓴 시간만큼의 물어본 비용만 냅니다. 그때까지 생긴 이익은 내 것입니다.', silence: '답 없음', silenceP: '물어본 비용뿐입니다. 가격이 유리하게 움직였다면 토큰을 되팔아 데스크는 원래 가격을, 나는 차액을 USDT로 받습니다.',
    cost: '물어보는 데 드는 비용', costSub: '거래소보다 0.2% 이상 유리했던 200 USDT 주문을 답이 온 뒤에 했다면 얼마나 손해였는지. 최대 7개월 데이터.', order: '주문', after: '{x} 뒤', gone: '4시간 뒤 이점이 사라진 비율', tail: '4시간 뒤, 20번 중 1번',
    replay: '에이전트가 언제 잡아 둘지 고를 때', replaySub: '밤에 자는 서울 사람에게 1,175번 물어보는 상황을 시간 순서대로 재현. 모든 판단은 이전 데이터만 사용.', r1: '물어보는 평균 비용', r2: '20번 중 1번', r3: '100번 중 1번', replayFine: '라이터는 최악의 고객을 상대로 본전(홀드당 +0.002%)입니다. WETH와 WBTC 팔기에서는 분명히 이득이고, WHSK와 WBTC 사기에서는 평균 비용이 조금 늘고 나쁜 경우가 줄었습니다. 자세한 내용과 한계는 저장소에 있습니다.',
    can: '누가 무엇을 할 수 있나', canHead: ['', 'AI 키', '가격 키', '데스크 주인', '나'], canRows: [['내 한도 안에서 주머니 돈으로 홀드 열기', '✓', '', '', '✓'], ['예라고 하기', '✕', '✕', '✕', '서명 한 번'], ['내 지갑이나 주머니의 돈 옮기기', '✕', '✕', '✕', '✓'], ['홀드를 놓거나 이익을 주머니로 정산', '✓', '', '', '✓'], ['홀드 중인 토큰 되가져가기', '✕', '✕', '✕', '']],
    buy: '사기', sell: '팔기', ex: '{v} {p}', cheaper: '{p}% 쌈', dearer: '{p}% 비쌈', above: '{p}% 높음', below: '{p}% 낮음', hold: '잡아 두기', ask: '그냥 묻기', skip: '두기', holdWhy: '{m} 기다리면 여기서는 평균 {w}%(20번 중 1번 {q}%) 손해였고, 잡아 두면 {h}%예요.', askWhy: '{m} 기다려도 {w}%였어요. 홀드 비용 {h}%보다 적어요.', skipWhy: '비용을 빼면 거래소보다 0.2% 이상 유리하지 않아요.', failed: '실시간 데이터를 읽지 못했어요: {e}',
    foot: 'HSK Chain Horizon Hackathon Seoul, 트랙 1. 컨트랙트는 아직 메인넷에 배포하지 않았고 감사받지 않았습니다. 영상의 데모는 HSK Chain 메인넷 개인 포크에서 실행됩니다.',
  },
  zh: {
    code: '代码和研究', h1: '一个花不了你的钱的交易 Agent。它只能先冻住价格，再问你。', lead: 'Jamkkan（잠깐）是韩国人让别人停一下时说的话。Agent 在 HSKSwap 上找到比交易所好的订单，柜台合约立刻用自己的钱换好，代币按这个价格挂在你名下，等你回答。',
    live: '此刻的 HSK Chain 主网', who: '首尔某人的一笔 100 USDT 订单，已含手续费和价格冲击。当地时间 {t}，预计 {m} 后回答。', liveFine: '只读页面，不会发生交易。等待成本来自数据集最后 30 天（到 {d}），实时价格来自 HSK Chain 公共 RPC、Binance 和 Gate。',
    yes: '同意', yesP: '签一次名，不付 gas。不管市场怎么走，按冻住的价格拿到代币。', no: '不要', noP: '只付用掉的那几分钟的提问费。这次冻价已有的收益仍归你。', silence: '不回答', silenceP: '只花提问费。如果价格对你有利，代币会换回去，柜台拿回本金，差额以 USDT 归你。',
    cost: '问一次人要付多少', costSub: '比交易所好至少 0.2% 的 200 USDT 订单，等回答之后再做要多付多少。最多七个月的数据。', order: '订单', after: '{x}后', gone: '4 小时后优惠消失', tail: '4 小时后，20 次里最差 1 次',
    replay: '让 Agent 挑着冻价', replaySub: '按时间顺序回放 1,175 次提问，一个晚上要睡觉的首尔人，每个判断只用当时之前的数据。', r1: '提问的平均成本', r2: '20 次里最差 1 次', r3: '100 次里最差 1 次', replayFine: '面对最坏的客户，做市方大致保本（每次 +0.002%）。WETH 和卖 WBTC 明显划算；WHSK 和买 WBTC 平均成本略升，换来更小的坏情况。细节和局限见仓库。',
    can: '谁能做什么', canHead: ['', 'AI 密钥', '报价密钥', '柜台主人', '你'], canRows: [['在你的限额内，用预存的小钱包开冻价', '✓', '', '', '✓'], ['说“同意”', '✕', '✕', '✕', '签一次名'], ['动你的钱包，或取走小钱包的钱', '✕', '✕', '✕', '✓'], ['放弃冻价，或把收益兑现进小钱包', '✓', '', '', '✓'], ['拿回已冻住的代币', '✕', '✕', '✕', '']],
    buy: '买', sell: '卖', ex: '{v} {p}', cheaper: '便宜 {p}%', dearer: '贵 {p}%', above: '高 {p}%', below: '低 {p}%', hold: '冻住', ask: '直接问', skip: '不动', holdWhy: '在这里等 {m} 平均亏 {w}%（20 次里有 1 次亏 {q}%），冻住只要 {h}%。', askWhy: '在这里等 {m} 平均只亏 {w}%，比冻价的 {h}% 便宜。', skipWhy: '算上成本，没有比交易所好 0.2% 以上。', failed: '读不到实时数据：{e}',
    foot: 'HSK Chain Horizon Hackathon Seoul，赛道 1。合约尚未部署到主网，也未经审计。视频里的演示跑在 HSK Chain 主网的本地分叉上。',
  },
};
const COST = [['sell', 'WETH', .22, .60, .89, 3.2, 31], ['buy', 'WETH', .09, .25, .43, 1.8, 14], ['sell', 'WBTC', .09, .27, .47, 2.2, 16], ['buy', 'WBTC', .02, .08, .15, 0, 3], ['sell', 'WHSK', .09, .31, .48, 1.7, 25], ['buy', 'WHSK', .14, .36, .62, 2.0, 31]];

const $ = id => document.getElementById(id);
let lang = new URLSearchParams(location.search).get('lang') || localStorage.getItem('lang') || 'en';
if (!T[lang]) lang = 'en';
const t = (k, v = {}) => String(T[lang][k] ?? k).replace(/\{(\w+)\}/g, (_, x) => v[x] ?? '');
const num = (x, d = 2) => x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = bps => num(Math.abs(bps) / 100);
const mins = m => { const n = Math.round(m); return n < 100 ? { en: `${n} min`, ko: `${n}분`, zh: `${n} 分钟` }[lang] : { en: `${num(n / 60, 1)} h`, ko: `${num(n / 60, 1)}시간`, zh: `${num(n / 60, 1)} 小时` }[lang]; };
const hours = h => ({ en: `${h} h`, ko: `${h}시간`, zh: ` ${h} 小时` }[lang]);
let live = null;
let stats = null;

async function rpc(calls) {
  let failure;
  for (const url of RPC) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(calls.map((c, id) => ({ jsonrpc: '2.0', id, ...c }))), signal: AbortSignal.timeout(12_000) });
      const body = await r.json();
      return calls.map((_, id) => body.find(x => x.id === id).result);
    } catch (e) { failure = e; }
  }
  throw failure;
}

/** Effective prices of a 100 USDT order on a Uniswap V3 pool, inside the active range. */
function orderPrices(sqrtX96, liquidity, dec) {
  const s = Number(sqrtX96) / 2 ** 96, L = Number(liquidity);
  const mid = s * s * 10 ** (dec - 6);
  const inUsdt = SIZE * 1e6 * 0.997, s2 = s + inUsdt / L, out = L * (1 / s - 1 / s2);
  const qty = SIZE / mid * 10 ** dec * 0.997, s3 = 1 / (1 / s + qty / L), usd = L * (s - s3) / 1e6;
  return { buy: SIZE / (out / 10 ** dec), sell: usd / (SIZE / mid) };
}

/** Realised volatility of the last 24 hours in bps per square-root hour, from five-minute closes. */
function hourlyVol(closes) {
  let sum = 0;
  for (let i = 1; i < closes.length; i++) sum += (Math.log(closes[i] / closes[i - 1]) * 1e4) ** 2;
  return closes.length > 100 ? Math.sqrt(sum / ((closes.length - 1) / 12)) : null;
}
const KLINES = {
  WHSK: ['https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=HSK_USDT&interval=5m&limit=288', k => Number(k[2])],
  WETH: ['https://data-api.binance.vision/api/v3/klines?symbol=ETHUSDT&interval=5m&limit=288', k => Number(k[4])],
  WBTC: ['https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=5m&limit=288', k => Number(k[4])],
};
let vols = {}, volsAt = 0;
async function readVols() {
  if (Date.now() - volsAt < 300_000) return;
  volsAt = Date.now();
  await Promise.all(Object.entries(KLINES).map(([a, [url, close]]) => fetch(url, { signal: AbortSignal.timeout(12_000) }).then(r => r.json()).then(b => { vols[a] = hourlyVol(b.map(close)); }).catch(() => {})));
}

function expectedMinutes(now) {
  const m = Math.floor((now / 60_000 + 540) % 1440);
  if (m < 450) return Math.min(480, 450 - m + 33);
  if (1440 - m < 33) return Math.min(480, 1440 - m + 450 + 33);
  return 33;
}

function decide(asset, side, edge, expected) {
  if (edge < 20) return { choice: 'skip' };
  const m = stats.markets[`${asset}:${side}`];
  const window = [30, 60, 120, 240, 480].find(w => w >= 2 * expected) ?? 480;
  const heat = vols[asset] ? Math.max(1, vols[asset] / m.sigmaPerHour) : 1;
  const rate = Math.max(stats.floorBpsPerHour, m.lossPerHour === null ? 5 : stats.load * m.lossPerHour * heat);
  const fee = rate * window / 60 * Math.max(0.1, Math.min(1, expected / window));
  const h = stats.horizons.reduce((a, b) => Math.abs(Math.log(b / expected)) < Math.abs(Math.log(a / expected)) ? b : a);
  const w = m.wait[h];
  const need = w.mean + stats.risk * Math.max(0, w.p95 - w.mean);
  return { choice: need > fee ? 'hold' : 'ask', fee, wait: w };
}

async function refresh() {
  try {
    stats ??= await (await fetch('stats.json')).json();
    await readVols();
    const assets = Object.keys(MARKETS);
    const [states, prices] = await Promise.all([
      rpc([{ method: 'eth_blockNumber', params: [] }, ...assets.flatMap(a => [{ method: 'eth_call', params: [{ to: MARKETS[a].pool, data: '0x3850c7bd' }, 'latest'] }, { method: 'eth_call', params: [{ to: MARKETS[a].pool, data: '0x1a686502' }, 'latest'] }])]),
      Promise.all(assets.map(a => fetch(MARKETS[a].url, { signal: AbortSignal.timeout(12_000) }).then(r => r.json()).then(MARKETS[a].read))),
    ]);
    live = { block: Number(BigInt(states[0])), at: Date.now(), rows: assets.map((asset, i) => {
      const sqrt = BigInt('0x' + states[1 + 2 * i].slice(2, 66)), L = BigInt(states[2 + 2 * i]);
      const p = orderPrices(sqrt, L, MARKETS[asset].dec), ref = prices[i];
      return { asset, ref, buy: p.buy, sell: p.sell, buyEdge: (ref / p.buy - 1) * 1e4, sellEdge: (p.sell / ref - 1) * 1e4 };
    }) };
    render();
  } catch (e) { $('rows').textContent = t('failed', { e: e.message }); }
}

function side(row, s, expected) {
  const edge = s === 'buy' ? row.buyEdge : row.sellEdge, d = decide(row.asset, s, edge, expected), digits = row.asset === 'WHSK' ? 5 : 2;
  const label = s === 'buy' ? (edge >= 0 ? 'cheaper' : 'dearer') : (edge >= 0 ? 'above' : 'below');
  const v = d.wait ? { m: mins(expected), w: pct(d.wait.mean), q: pct(d.wait.p95), h: pct(d.fee) } : {};
  return `<div class="side ${d.choice}"><div class="r"><span>${t(s)} ${num(row[s], digits)}</span><span class="${edge >= 0 ? 'up' : 'down'}">${t(label, { p: pct(edge) })}</span></div><div class="c">${t(d.choice)}</div><p>${t(d.choice + 'Why', v)}</p></div>`;
}

function render() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : lang;
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t, { d: stats ? new Date(stats.asOf * 1000).toISOString().slice(0, 10) : '' });
  for (const b of document.querySelectorAll('[data-lang]')) b.setAttribute('aria-pressed', b.dataset.lang === lang);
  $('cost').innerHTML = `<tr><th>${t('order')}</th>${[1, 4, 8].map(h => `<th>${t('after', { x: hours(h) })}</th>`).join('')}<th>${t('tail')}</th><th>${t('gone')}</th></tr>` + COST.map(([s, a, x1, x4, x8, tail, gone]) => `<tr><td>${t(s)} ${a}</td><td>${num(x1)}%</td><td>${num(x4)}%</td><td>${num(x8)}%</td><td>${num(tail, 1)}%</td><td>${gone}%</td></tr>`).join('');
  $('can').innerHTML = `<tr>${T[lang].canHead.map(x => `<th>${x}</th>`).join('')}</tr>` + T[lang].canRows.map(r => `<tr>${r.map(x => `<td class="${x === '✕' ? 'x' : ''}">${x}</td>`).join('')}</tr>`).join('');
  if (!live) return;
  const expected = expectedMinutes(Date.now()), local = new Date(Date.now() + 540 * 60_000).toISOString().slice(11, 16);
  $('who').textContent = t('who', { t: local, m: mins(expected) });
  $('stamp').textContent = `#${num(live.block, 0)} · ${new Date(live.at).toLocaleTimeString()}`;
  $('rows').innerHTML = live.rows.map(row => `<div class="row"><div><b>${row.asset}</b><small>${t('ex', { v: MARKETS[row.asset].at, p: num(row.ref, row.asset === 'WHSK' ? 5 : 2) })}</small></div>${side(row, 'buy', expected)}${side(row, 'sell', expected)}</div>`).join('');
}

document.addEventListener('click', e => { const l = e.target.closest('[data-lang]')?.dataset.lang; if (l) { lang = l; localStorage.setItem('lang', l); render(); } });
if (VIDEO) $('video').innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${VIDEO}" title="Jamkkan demo" allow="fullscreen; picture-in-picture" allowfullscreen></iframe>`;
render();
refresh();
setInterval(refresh, 30_000);
