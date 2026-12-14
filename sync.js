// Deepcoin 同步（余额 + 持仓，稳健版）
// 原则：余额任何异常都不覆盖上一次成功的 balance.json（失败即止）；
//       持仓单独写入 positions.json，持仓读取失败不影响余额。

const crypto = require('crypto');
const fs = require('fs');

const BASE = (process.env.DC_BASE || 'https://api.deepcoin.com').replace(/\/+$/, '');
const KEY = process.env.DC_KEY;
const SECRET = process.env.DC_SECRET;
const PASS = process.env.DC_PASS;
const ENC_KEY = (process.env.ENC_KEY || '').trim();

function sign(ts, path) {
  return crypto.createHmac('sha256', SECRET).update(ts + 'GET' + path + '').digest('base64');
}

const toNum = (v) => {
  if (v == null) return null;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? n : null;
};

async function get(path) {
  const ts = new Date().toISOString();
  const headers = {
    'DC-ACCESS-KEY': KEY,
    'DC-ACCESS-SIGN': sign(ts, path),
    'DC-ACCESS-TIMESTAMP': ts,
    'DC-ACCESS-PASSPHRASE': PASS || '',
    'Content-Type': 'application/json',
  };
  const res = await fetch(BASE + path, { method: 'GET', headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { status: res.status, json, raw: text };
}

function listOf(json) {
  if (!json) return [];
  const d = json.data;
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object') return [d];
  return [];
}

// AES-256-GCM：iv(12) + tag(16) + 密文 的 base64
function encrypt(obj, pass) {
  const key = crypto.createHash('sha256').update(String(pass), 'utf8').digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

// ── 持仓归一化 ─────────────────────────────────────────────
function pick(o, ...names) {
  const k = Object.keys(o).find((x) => names.includes(x.toLowerCase()));
  return k !== undefined ? o[k] : undefined;
}

function normalizeRow(o, ctMap) {
  const pos = toNum(pick(o, 'pos', 'size', 'possz', 'pos_sz', 'hold', 'amount', 'vol', 'totalpos', 'sz'));
  const px = toNum(pick(o, 'avgpx', 'avgprice', 'openavgpx', 'openavgprice', 'costpx', 'avg', 'price', 'opx'));
  if (!(pos > 0) || !(px > 0)) return null;

  let side = String(pick(o, 'posside', 'side', 'direction', 'pos_side') || '').toLowerCase();
  if (!['long', 'short'].includes(side)) side = side.includes('short') || side === 'sell' ? 'short' : 'long';

  const sym = String(pick(o, 'instid', 'symbol', 'inst', 'ccy', 'contract') || 'UNKNOWN').toUpperCase();

  // pos 为合约张数（App 合并弹窗口径）；ctVal 为每张合约面值（base 币），size 为折算币数；拿不到面值时退回张数
  const cv = ctMap[sym];
  let size = pos;
  if (cv != null && cv > 0) size = pos * cv;
  const lever = toNum(pick(o, 'lever', 'leverage'));

  return { sym, side, pos, size, px, lever, ctVal: cv != null ? cv : null };
}

function extractPositions(json, ctMap) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node !== 'object') return;
    const row = normalizeRow(node, ctMap);
    if (row) { out.push(row); return; }
    for (const k of Object.keys(node)) walk(node[k]);
  };
  walk(json && json.data !== undefined ? json.data : json);
  return out;
}

// 合约面值（ctVal）候选路径
const INSTRUMENT_PATHS = [
  '/deepcoin/market/instruments?instType=SWAP',
  '/deepcoin/market/instruments',
];

async function fetchCtVal() {
  const map = {};
  const debug = { paths: [] };
  for (const path of INSTRUMENT_PATHS) {
    const res = await get(path);
    debug.paths.push({ path, status: res.status, head: String(res.raw || '').slice(0, 160) });
    if (res.status !== 200) continue;
    const walk = (node) => {
      if (!node) return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (typeof node !== 'object') return;
      const id = String(node.instId || node.symbol || '').toUpperCase();
      const cv = toNum(node.ctVal);
      if (id && cv != null) map[id] = cv;
      for (const k of Object.keys(node)) walk(node[k]);
    };
    walk(res.json && res.json.data !== undefined ? res.json.data : res.json);
    if (Object.keys(map).length) break;
  }
  debug.count = Object.keys(map).length;
  return { map, debug };
}

// 持仓接口候选路径：依次探测，第一个返回非空分仓即用
const POSITION_PATHS = [
  '/deepcoin/account/positions?instType=SWAP',
  '/deepcoin/account/positions',
  '/deepcoin/trade/position?instType=SWAP',
  '/deepcoin/trade/positions',
];

async function fetchPositions() {
  let rows = [];
  let usedPath = '';
  const { map: ct, debug: ctDebug } = await fetchCtVal();
  for (const path of POSITION_PATHS) {
    const res = await get(path);
    if (res.status !== 200) {
      console.log(`[positions] ${path} status=${res.status}`);
      continue;
    }
    const got = extractPositions(res.json, ct);
    if (got.length) { rows = got; usedPath = path; break; }
    console.log(`[positions] ${path} 未解析到持仓`);
  }
  return { rows, usedPath, ctDebug };
}

async function main() {
  // 1) 密钥缺失 → 直接失败，不写文件
  if (!KEY || !SECRET || !ENC_KEY) {
    console.error('缺少密钥：DC_KEY / DC_SECRET / ENC_KEY');
    process.exit(1);
  }

  // 2) 合约账户
  const swap = await get('/deepcoin/account/balances?instType=SWAP');
  if (swap.status !== 200) {
    console.error('合约接口失败，status=' + swap.status + ' raw=' + String(swap.raw).slice(0, 200));
    process.exit(1);
  }
  let equitySum = 0, balSum = 0, hasEquity = false;
  for (const it of listOf(swap.json)) {
    const eq = toNum(it.equity);
    const bal = toNum(it.bal);
    if (eq != null) { equitySum += eq; hasEquity = true; }
    if (bal != null) balSum += bal;
  }

  // 3) 资金账户（现货零头）
  const fund = await get('/deepcoin/account/balances');
  if (fund.status !== 200) {
    console.error('资金接口失败，status=' + fund.status + ' raw=' + String(fund.raw).slice(0, 200));
    process.exit(1);
  }
  let fundEquity = 0, fundBal = 0;
  for (const it of listOf(fund.json)) {
    const eq = toNum(it.equity);
    const bal = toNum(it.bal);
    if (eq != null) fundEquity += eq;
    if (bal != null) fundBal += bal;
  }

  const equity = hasEquity ? equitySum : balSum;
  const total = Math.round((equity + fundEquity) * 100) / 100;
  const wallet = Math.round((balSum + fundBal) * 100) / 100;

  // 4) 合理性校验：为 0 或负数一律视为异常，不覆盖上一次成功数据
  if (!(total > 0) || !(wallet >= 0)) {
    console.error('金额异常，拒绝写入：total=' + total + ' wallet=' + wallet);
    process.exit(1);
  }

  const balancePayload = {
    total,
    wallet,
    currency: 'USD',
    source: 'deepcoin',
    updated_at: new Date().toISOString(),
  };
  fs.writeFileSync('balance.json', JSON.stringify({ v: 2, enc: encrypt(balancePayload, ENC_KEY) }, null, 2) + '\n');

  // 5) 持仓（独立写入；失败不影响已落盘的余额）
  try {
    const pos = await fetchPositions();
    const posPayload = {
      positions: pos.rows,
      updated_at: new Date().toISOString(),
      source: 'deepcoin',
      used_path: pos.usedPath,
      ct_debug: pos.ctDebug,
    };
    fs.writeFileSync('positions.json', JSON.stringify({ v: 2, enc: encrypt(posPayload, ENC_KEY) }, null, 2) + '\n');
    console.log(`ok total=${total} wallet=${wallet} positions=${pos.rows.length} via ${pos.usedPath || 'none'}`);
  } catch (e) {
    console.error('持仓读取失败（不影响余额）：' + String(e && e.message ? e.message : e));
  }
}

main().catch((e) => {
  // 失败即止：不写 balance.json，让 workflow 以失败收场
  console.error('同步失败：' + String(e && e.stack ? e.stack : e));
  process.exit(1);
});
