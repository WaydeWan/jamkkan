import { T } from './i18n.js';

const $ = id => document.getElementById(id);
let lang = new URLSearchParams(location.search).get('lang') || localStorage.getItem('lang') || 'en';
if (!T[lang]) lang = 'en';
let S = null;
let skew = 0;          // chain clock minus this computer's clock, seconds
let picked = 'WETH:sell';
let sending = new Set();
const attacks = {};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const t = (key, vars = {}) => String(T[lang][key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
const now = () => Date.now() / 1000 + skew;
const num = (x, d = 2) => x === null || x === undefined ? '–' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const price = (a, x) => x === null || x === undefined ? '–' : num(x, a === 'WHSK' ? 5 : 2);
const pct = (bps, d = 2) => num(Math.abs(bps) / 100, d);
const qty = (token, x) => token === 'USDT' ? `${num(x)} USDT` : `${num(x, token === 'WHSK' ? 1 : token === 'WETH' ? 5 : 6)} ${token}`;
const mins = m => {
  const n = Math.max(0, Math.round(m));
  if (n < 1) return { en: 'a few seconds', ko: '몇 초', zh: '几秒' }[lang];
  if (n < 100) return { en: `${n} min`, ko: `${n}분`, zh: `${n} 分钟` }[lang];
  return { en: `${num(n / 60, 1)} h`, ko: `${num(n / 60, 1)}시간`, zh: `${num(n / 60, 1)} 小时` }[lang];
};
const left = s => s <= 0 ? '0:00' : s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const local = at => { const d = new Date((at + S.settings.clock.utcOffsetMin * 60) * 1000); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };

async function post(path, data) {
  const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const out = await r.json();
  if (!r.ok) throw new Error(out.error ?? r.status);
  return out;
}

function html(el, markup) { if (el.dataset.m !== markup) { el.dataset.m = markup; el.innerHTML = markup; } }

// ------------------------------------------------------------ cards

function askLine(c) { return c.headline || t(c.side === 'buy' ? 'askBuy' : 'askSell', { a: c.asset, p: pct(c.edgeBps) }); }

function against(c) {
  if (!c.nowPrice) return '';
  const diff = (c.side === 'buy' ? c.nowPrice / c.price - 1 : c.price / c.nowPrice - 1) * 100;
  if (Math.abs(diff) < 0.02) return `<span>${t('same')}</span>`;
  return diff > 0 ? `<span class="up">${t('better', { p: num(diff) })}</span>` : `<span class="down">${t('worse', { p: num(-diff) })}</span>`;
}

function openCard(c) {
  const share = Math.max(0, Math.min(1, (c.expiry - now()) / (c.expiry - c.openedAt))) * 100;
  const held = c.holdId !== null;
  const busy = sending.has(c.id) || c.leaving;
  return `<article class="card ${held ? '' : 'plain'}" data-card="${c.id}">
    <div class="strip"><i data-strip="${c.id}" style="width:${share.toFixed(2)}%"></i><span data-left="${c.id}">${t('left', { t: left(c.expiry - now()) })}</span></div>
    <div class="in">
      <div class="ask">${esc(askLine(c))}</div>${c.note ? `<div class="note">${esc(c.note)}</div>` : ''}
      <div class="deal"><div><small>${t('pay')}</small><b>${qty(c.payToken, c.pay)}</b></div><em>→</em><div><small>${t('get')}</small><b>${qty(c.receiveToken, c.receive)}</b></div></div>
      <dl class="kv">
        <dt>${t(held ? 'yourPrice' : 'poolOpen')}</dt><dd>${price(c.asset, c.price)}</dd>
        <dt>${t('poolNow')}</dt><dd>${price(c.asset, c.nowPrice)} ${against(c)}</dd>
        <dt>${t('exch')}</dt><dd>${price(c.asset, S.market.find(m => m.asset === c.asset)?.ref?.mid)}</dd>
        ${held ? `<dt>${t('fee')}</dt><dd><span data-fee="${c.id}">${num(c.feeNow ?? c.minFee, 3)}</span> · ${t('feeMax', { x: num(c.fee, 2) })}</dd>` : ''}
      </dl>
      <div class="buttons"><button data-no="${c.id}" ${busy ? 'disabled' : ''}>${held && (c.gainNow ?? 0) >= 0.02 ? t('noGain', { g: num(c.gainNow) }) : t('no')}</button><button class="yes" data-yes="${c.id}" ${busy ? 'disabled' : ''}>${t('yes')}</button></div>
      <div class="fine">${c.leaving ? t('leaving') : held ? t('noSay', { x: num(c.fee, 2), t: local(c.answerBy) }) : t('noHold', { m: num(c.yesFee, 3), x: num(c.yesFeeMax, 2) })}</div>
    </div></article>`;
}

function closedCard(c) {
  const m = mins(c.answerMin ?? 0);
  const f = num(c.feePaid, 3);
  const text = c.status === 'taken'
    ? (Math.abs(c.savedUsdt ?? 0) >= 0.01 ? t('takenText', { m, price: price(c.asset, c.price), now: price(c.asset, c.poolPriceThen), s: num(c.savedUsdt), f }) : t('takenSame', { m, price: price(c.asset, c.price), f }))
    : c.status === 'cashedOut' ? t(c.answerMin === undefined ? 'cashText' : 'noCashText', { m, g: num(c.gain), f })
    : c.status === 'declined' ? t('declText')
    : c.answerMin === undefined ? t('ranText', { f }) : t('noText', { m, f });
  return `<div class="closed"><div class="r"><b>#${c.id} ${t(c.side)} ${c.asset}</b><span class="tag ${c.status}">${t(c.status)}</span></div><p>${text}</p></div>`;
}

function cards() {
  const open = S.cards.filter(c => c.status === 'open' || c.status === 'asking').reverse();
  const closed = S.cards.filter(c => c.closedAt !== undefined).sort((a, b) => b.closedAt - a.closedAt).slice(0, 8);
  const markup = (open.length ? open.map(openCard).join('') : `<div class="empty"><b>${t('waiting')}</b>${t('waitingSub')}</div>`) + closed.map(closedCard).join('');
  // the strip and the clock move every second; everything else only when it changes
  const el = $('cards');
  const key = JSON.stringify([lang, open.map(c => [c.id, c.status, c.holdId, c.price, c.nowPrice?.toFixed(6), c.headline, sending.has(c.id), c.leaving, c.fee, (c.gainNow ?? 0) >= 0.02 && c.gainNow.toFixed(2), S.market.find(m => m.asset === c.asset)?.ref?.mid]), closed.map(c => [c.id, c.status])]);
  if (el.dataset.key !== key) { el.dataset.key = key; const top = el.scrollTop; el.innerHTML = markup; el.scrollTop = top; }
}

function tickCards() {
  if (!S) return;
  for (const c of S.cards) {
    if (c.status !== 'open' && c.status !== 'asking') continue;
    const share = Math.max(0, Math.min(1, (c.expiry - now()) / (c.expiry - c.openedAt)));
    const strip = document.querySelector(`[data-strip="${c.id}"]`);
    if (strip) strip.style.width = `${(share * 100).toFixed(2)}%`;
    const l = document.querySelector(`[data-left="${c.id}"]`);
    if (l) l.textContent = t('left', { t: left(c.expiry - now()) });
    const f = document.querySelector(`[data-fee="${c.id}"]`);
    if (f) f.textContent = num(Math.max(c.minFee, c.fee * (1 - share)), 3);
  }
  const local = new Date((now() + S.settings.clock.utcOffsetMin * 60) * 1000);
  $('clock').textContent = `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
  const m = local.getUTCHours() * 60 + local.getUTCMinutes();
  const q = S.settings.clock;
  const quiet = q.quietFrom !== q.quietTo && (m - q.quietFrom + 1440) % 1440 < (q.quietTo - q.quietFrom + 1440) % 1440;
  $('asleep').textContent = quiet ? t('asleep') : t('awake');
}

// ------------------------------------------------------------ centre

function sideBox(row, side) {
  const d = S.decisions[`${row.asset}:${side}`];
  const edge = side === 'buy' ? row.buyEdge : row.sellEdge;
  if (!d || edge === null) return `<div class="side skip"><div class="r"><b>${t(side)}</b><span class="pct">–</span></div></div>`;
  const good = edge >= 0;
  const label = side === 'buy' ? (good ? 'underEx' : 'overEx') : (good ? 'underSell' : 'overSell');
  const choice = { hold: t('hold'), ask: t('justAsk'), skip: t('skip') }[d.choice];
  const vars = { m: mins(d.expectedMin), w: d.wait ? pct(d.wait.mean, 2) : '–', q: d.wait ? pct(d.wait.p95, 2) : '–', h: d.expectedFeeBps === null ? '–' : pct(d.expectedFeeBps, 2) };
  const why = d.choice === 'hold' ? t('holdWhy', vars) : d.choice === 'ask' ? t('askWhy', vars) : d.why === 'not-allowed' ? t('offWhy') : t('skipWhy');
  return `<div class="side ${d.choice}"><div class="r"><b>${t(side)} ${price(row.asset, side === 'buy' ? row.buyPrice : row.sellPrice)}</b><span class="pct ${good ? 'up' : 'down'}">${t(label, { p: pct(edge) })}</span></div><div class="choice">${choice}</div><p>${why}</p></div>`;
}

function market() {
  html($('market'), S.market.map(row => `<div class="mk"><div class="name"><b>${row.asset}</b><small>${t('exchange', { p: row.ref ? price(row.asset, row.ref.mid) : '–' })}</small></div>${sideBox(row, 'buy')}${sideBox(row, 'sell')}</div>`).join(''));
}

function chart() {
  const [asset, side] = picked.split(':');
  const m = S.stats.markets[picked];
  const hs = S.stats.horizons.filter(h => m.wait[h]);
  const rate = Math.max(S.stats.floorBpsPerHour, S.stats.load * (m.lossPerHour ?? 2.5)) / 100;
  const W = 560, H = 268, L = 46, R = 14, Tp = 12, B = 40;
  const x = h => L + (Math.log(h) - Math.log(10)) / (Math.log(480) - Math.log(10)) * (W - L - R);
  const max = Math.max(0.4, ...hs.map(h => m.wait[h].mean / 100), rate * 8) * 1.12;
  const y = v => Tp + (1 - Math.min(v, max) / max) * (H - Tp - B);
  const line = f => hs.map((h, i) => `${i ? 'L' : 'M'}${x(h).toFixed(1)},${y(f(h)).toFixed(1)}`).join('');
  const ticks = [0, 1, 2, 3, 4].map(i => max * i / 4);
  const mean = h => m.wait[h].mean / 100;
  const hold = h => rate * h / 60;
  const endX = x(hs[hs.length - 1]);
  html($('chart'), `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('cost'))}">
    ${ticks.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e7dfc8"/><text x="${L - 7}" y="${y(v) + 4}" text-anchor="end" font-size="12" fill="#6d6552">${num(v, max < 1 ? 2 : 1)}%</text>`).join('')}
    ${hs.map(h => `<text x="${x(h)}" y="${H - B + 18}" text-anchor="middle" font-size="12" fill="#6d6552">${h}</text>`).join('')}
    <text x="${(L + W - R) / 2}" y="${H - 4}" text-anchor="middle" font-size="12" fill="#6d6552">${t('minutes')}</text>
    <path d="${line(mean)}" fill="none" stroke="#b8371f" stroke-width="3"/><path d="${line(hold)}" fill="none" stroke="#17130a" stroke-width="3" stroke-dasharray="7 5"/>
    ${hs.map(h => `<circle cx="${x(h)}" cy="${y(mean(h))}" r="4.5" fill="#b8371f"><title>${h} min: ${num(mean(h))}% (${t('cWorst')}: ${num(m.wait[h].p95 / 100)}%)</title></circle>`).join('')}
    <text x="${x(240) - 6}" y="${y(Math.max(mean(240), hold(240))) - 15}" text-anchor="end" font-size="13.5" font-weight="700" fill="#b8371f">${t('cWait')}: ${num(mean(240))}% · 4 h</text>
    <text x="${endX}" y="${Math.min(H - B - 8, y(hold(240)) + 30)}" text-anchor="end" font-size="13.5" font-weight="700" fill="#17130a">${t('cHold')}: ${num(hold(240))}% · 4 h</text>
  </svg>`);
  $('costSub').textContent = t('costSub', { a: asset, s: t(side), n: num(m.samples, 0) });
  html($('pick'), Object.keys(S.stats.markets).map(k => `<button data-pick="${k}" aria-pressed="${k === picked}">${k.split(':')[0]} ${t(k.split(':')[1])}</button>`).join(''));
}

function noteText(n) {
  const d = n.data;
  const vars = { ...d, a: d.asset ? `${d.asset}` : '', p: d.edgeBps === undefined ? '' : pct(d.edgeBps), saved: d.saved === undefined ? '' : num(d.saved), fee: d.fee === undefined ? '' : num(d.fee, 3), gain: d.gain === undefined ? '' : num(d.gain),
    side: d.side ? t(d.side === 'buy' ? 'sideBuy' : 'sideSell') : '', usdt: d.usdt === undefined ? '' : num(d.usdt, 0), r: d.result ? t('refused', { r: d.result }) : t('worked') };
  return esc(t(`n_${n.kind}`, vars));
}

function notes() {
  html($('notes'), [...S.notes].reverse().slice(0, 40).map(n => {
    const local = new Date((n.at + S.settings.clock.utcOffsetMin * 60) * 1000);
    return `<div class="${['hold', 'yes', 'cash-out'].includes(n.kind) ? 'hot' : ''}"><time>${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}</time><span>${noteText(n)}</span></div>`;
  }).join('') || `<p class="sub">…</p>`);
}

// ------------------------------------------------------------ right

function money() {
  const w = S.wallet, p = S.purse;
  const mark = a => S.market.find(m => m.asset === a)?.ref?.mid ?? 0;
  const lockedUsdt = S.cards.filter(c => c.status === 'open' && c.holdId !== null).reduce((a, c) => a + (c.side === 'buy' ? c.receive * mark(c.asset) : c.receive), 0);
  html($('money'), `
    <div class="box"><div class="r"><b>${t('wallet')}</b><b class="big">${num(w.USDT)} USDT</b></div><p>${['WHSK', 'WETH', 'WBTC'].map(a => qty(a, w[a])).join(' · ')}</p><p>${t('walletSub')}</p></div>
    <div class="box purse"><div class="r"><b>${t('purse')}</b><b class="big">${num(p.balance, 3)} USDT</b></div><p>${t('purseSub', { s: num(p.spentToday, 3), d: num(p.maxFeePerDay, 0), h: num(p.maxFeePerHold, 2) })}</p></div>
    <div class="box"><div class="r"><b>${t('desk')}</b><b class="big">${num(S.deskBalances.USDT, 0)} USDT</b></div><p>${['WHSK', 'WETH', 'WBTC'].map(a => qty(a, S.deskBalances[a])).join(' · ')}</p><p>${t('deskSub', { l: num(lockedUsdt), e: num(S.earned, 3) })}</p></div>`);
}

function results() {
  const s = S.summary;
  const list = s.positions.filter(p => p.qty !== 0).map(p => t('pnl', { q: num(p.qty, p.asset === 'WHSK' ? 1 : 5), a: p.asset, p: (p.pnl >= 0 ? '+' : '') + num(p.pnl) })).join('; ');
  html($('results'), `<div class="results"><div><small>${t('q')} / ${t('y')}</small><b>${s.questions} / ${s.yes}</b></div><div><small>${t('fees')}</small><b>${num(s.fees, 3)}</b></div><div><small>${t('savedL')}</small><b class="up">${num(s.saved)}</b></div><div><small>${t('gainsL')}</small><b class="up">${num(s.gains)}</b></div></div>
    <p><b class="${s.net >= 0 ? 'up' : 'down'}">${t('net', { n: (s.net >= 0 ? '+' : '') + num(s.net) })}</b> · ${list ? t('pos', { list }) : t('posNone')}</p>`);
}

const KINDS = ['agent-take', 'agent-forge', 'agent-purse', 'quoter-withdraw', 'owner-grab', 'owner-pool', 'stranger-letgo'];
function breakIt() {
  html($('attacks'), KINDS.map(k => `<button class="atk ${attacks[k] ? 'done' : ''}" data-attack="${k}">${t('atk-' + k)}<span>${attacks[k] ? (attacks[k].result ? t('refused', { r: attacks[k].result }) : t('worked')) : t('tryIt')}</span></button>`).join(''));
}

function sim() {
  const el = $('sim');
  const key = lang + S.paused;
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.innerHTML = `<select id="simAsset">${['WETH', 'WBTC', 'WHSK'].map(a => `<option>${a}</option>`).join('')}</select>
    <button data-trade="buy">${t('someoneBuys', { x: '900' })}</button><button data-trade="sell">${t('someoneSells', { x: '900' })}</button>
    <button data-jump="10">${t('jump10')}</button><button data-jump="60">${t('jump60')}</button><button data-jump="240">${t('jump240')}</button><button data-last="1">${t('lastMin')}</button><button data-pause="${S.paused ? 0 : 1}">${t(S.paused ? 'resume' : 'pause')}</button>`;
}

// ------------------------------------------------------------ chat

function chat() {
  const { turns, proposals } = S.chat;
  const draft = proposals.filter(p => p.status === 'draft').slice(-1);
  const show = (k, v) => k === 'minEdgeBps' ? v / 100 : k === 'quietFrom' || k === 'quietTo' ? `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}` : Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? '✓' : '✗') : v;
  const markup = turns.slice(-10).map(x => `<div class="turn ${x.role}">${esc(x.text)}</div>`).join('')
    + draft.map(p => `<div class="proposal"><b>${t('setting')}</b><br>${Object.entries(p.change).map(([k, v]) => `${esc(T[lang].set[k] ?? k)}: <b>${esc(show(k, v))}</b>`).join('<br>')}<br><button class="go" data-prop="${p.id}" data-apply="1">${t('apply')}</button><button data-prop="${p.id}">${t('drop')}</button></div>`).join('');
  const el = $('turns');
  if (el.dataset.m !== markup) { html(el, markup); el.scrollTop = el.scrollHeight; }
  html($('hints'), T[lang].hints.map(h => `<button type="button" data-hint="${esc(h)}">${esc(h)}</button>`).join(''));
}

// ------------------------------------------------------------ wiring

function statics() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : lang;
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t, { size: S ? num(S.settings.sizeUsdt, 0) : '' });
  for (const b of document.querySelectorAll('[data-lang]')) b.setAttribute('aria-pressed', b.dataset.lang === lang);
  if (S) { $('fork').textContent = t('fork', { n: num(S.startBlock, 0) }); $('model').textContent = S.chat.model ? t('model', { m: S.chat.model }) : t('noModel'); }
}

function render() {
  if (!S) return;
  statics(); cards(); market(); chart(); notes(); money(); results(); breakIt(); sim(); chat(); tickCards();
}

async function signDialog(id) {
  const dlg = $('sign');
  sending.add(id); cards();
  let out;
  try { out = await post('/api/preview', { card: id }); } finally { sending.delete(id); render(); }
  const { card, typedData } = out;
  const m = typedData.message;
  dlg.innerHTML = `<div class="dlg"><h3>${t('signT')}</h3><p>${t('signP')}</p><p><b style="color:var(--ink)">${t('decode', { pay: qty(card.payToken, card.pay), get: qty(card.receiveToken, card.receive), id: card.holdId })}</b></p>
    <pre>${esc(`PermitWitnessTransferFrom (Permit2, HSK Chain ${typedData.domain.chainId})\n  token      ${m.permitted.token}\n  amount     ${m.permitted.amount}\n  spender    ${m.spender}  (the desk)\n  deadline   ${m.deadline}\n  witness    Take { holdId ${m.witness.holdId}, tokenOut ${m.witness.tokenOut}, amountOut ${m.witness.amountOut} }`)}</pre>
    <div class="buttons"><button data-close>${t('cancel')}</button><button class="yes" data-sign="${card.id}">${t('signYes')}</button></div></div>`;
  dlg.showModal();
}

async function answer(id, a) {
  sending.add(id); cards();
  try { await post('/api/answer', { card: id, answer: a }); } catch (e) { alert(e.message); } finally { sending.delete(id); render(); }
}

document.addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  const d = b.dataset;
  try {
    if (d.lang) { lang = d.lang; localStorage.setItem('lang', lang); post('/api/lang', { lang }); render(); }
    else if (d.no) await answer(Number(d.no), 'no');
    else if (d.yes) await signDialog(Number(d.yes));
    else if (d.sign) { $('sign').close(); await answer(Number(d.sign), 'yes'); }
    else if ('close' in d) $('sign').close();
    else if (d.pick) { picked = d.pick; chart(); }
    else if (d.attack) { b.disabled = true; attacks[d.attack] = await post('/api/demo', { action: 'attack', kind: d.attack }); b.disabled = false; breakIt(); }
    else if (d.trade) { b.disabled = true; await post('/api/demo', { action: 'trade', asset: $('simAsset').value, side: d.trade, usdt: 900 }); b.disabled = false; }
    else if (d.jump) { b.disabled = true; await post('/api/demo', { action: 'jump', minutes: Number(d.jump) }); b.disabled = false; }
    else if (d.last) {
      const c = S.cards.filter(x => x.status === 'open').at(-1);
      if (c) { b.disabled = true; await post('/api/demo', { action: 'jump', minutes: Math.max(0.1, (c.answerBy - now()) / 60 + 0.2) }); b.disabled = false; }
    }
    else if (d.pause) await post('/api/pause', { paused: d.pause === '1' });
    else if (d.prop) await post('/api/proposal', { id: Number(d.prop), apply: d.apply === '1' });
    else if (d.hint) { $('text').value = d.hint; $('text').focus(); }
  } catch (error) { b.disabled = false; alert(error.message); }
});

$('say').addEventListener('submit', async e => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text) return;
  $('text').value = '';
  const button = $('say').querySelector('button');
  button.disabled = true;
  S.chat.turns.push({ role: 'user', text });
  chat();
  try { await post('/api/chat', { text, lang }); } catch (error) { S.chat.turns.push({ role: 'assistant', text: error.message }); chat(); } finally { button.disabled = false; }
});

new EventSource('/api/events').onmessage = e => { S = JSON.parse(e.data); skew = S.now - Date.now() / 1000; render(); };
setInterval(tickCards, 1000);
statics();
