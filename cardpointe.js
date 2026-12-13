/**
 * cardpointe.js — CardPointe payments for the Green Hills POS
 * -----------------------------------------------------------
 * Drop this file next to server.js and add ONE line to server.js
 * (after `app` and your pg `pool` exist, BEFORE any catch-all route):
 *
 *     require('./cardpointe')(app, pool);
 *
 * What it does
 *   • Runs card-present sales on the CardPointe Integrated Terminal (tap / dip / swipe)
 *   • Voids or refunds through the CardPointe Gateway using the sale's retref
 *   • Keeps every payment in its own Postgres table (cp_transactions) as an audit trail
 *   • Keeps the CardPointe credentials on the server — the browser never sees them
 *
 * Settings come from Railway environment variables first, then from the
 * POS Settings screen (saved in the cp_config table):
 *   CP_MODE           demo | test | live         (demo = simulated, no real charges)
 *   CP_MERCHID        Merchant ID
 *   CP_SITE           Gateway site name, e.g. "fts"   → https://fts(-uat).cardconnect.com
 *   CP_TERMINAL_SITE  Terminal site name (if different) → https://<site>(-uat).cardpointe.com
 *   CP_GATEWAY_USER   Gateway API username
 *   CP_GATEWAY_PASS   Gateway API password
 *   CP_TERMINAL_KEY   Integrated Terminal API key
 *   CP_SURCHARGE      on | off   credit card surcharge (Merchant Surcharge Program)
 *   CP_SURCHARGE_MERCHID  Surcharge MID — card sales run on this MID while surcharging is on
 *   CP_SURCHARGE_RATE     Rate in % shown to cashiers/customers and used in Demo mode.
 *                         The REAL rate is set on the MID by CardPointe; the gateway adds it.
 *   POS_API_KEY       (strongly recommended) shared secret every register must send
 *
 * Requires Node 18+ (built-in fetch) and the `pg` package your server already uses.
 */
'use strict';
const express = require('express');

const ENV_MAP = {
  mode: 'CP_MODE', merchid: 'CP_MERCHID', site: 'CP_SITE', terminalSite: 'CP_TERMINAL_SITE',
  gatewayUser: 'CP_GATEWAY_USER', gatewayPass: 'CP_GATEWAY_PASS', terminalKey: 'CP_TERMINAL_KEY',
  surcharge: 'CP_SURCHARGE', surchargeMerchid: 'CP_SURCHARGE_MERCHID', surchargeRate: 'CP_SURCHARGE_RATE',
};
const SECRET_KEYS = ['gatewayUser', 'gatewayPass', 'terminalKey'];
const AUTH_TIMEOUT_MS = 150000;   // customer has up to ~2.5 minutes to present a card
const MAX_CENTS = 1000000;        // $10,000 safety cap per charge

module.exports = function mountCardPointe(app, pool) {
  if (!pool) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  const router = express.Router();
  router.use(express.json({ limit: '100kb' }));

  // ---------------------------------------------------------------- DB
  const ready = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS cp_config (
      id INT PRIMARY KEY DEFAULT 1, data JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT now(), CONSTRAINT cp_config_one_row CHECK (id = 1))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS cp_transactions (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now(),
      kind TEXT NOT NULL,            -- sale | void | refund
      status TEXT NOT NULL,          -- pending | approved | declined | retry | cancelled | busy | error | unknown
      mode TEXT, orderid TEXT, retref TEXT, parent_retref TEXT,
      hsn TEXT, register TEXT, cashier TEXT,
      amount_cents INTEGER, authcode TEXT, account TEXT,
      respcode TEXT, resptext TEXT, raw JSONB)`);
    // Surcharge support: which MID ran the charge (refunds must use the same MID) and the surcharge added
    await pool.query('ALTER TABLE cp_transactions ADD COLUMN IF NOT EXISTS merchid TEXT');
    await pool.query('ALTER TABLE cp_transactions ADD COLUMN IF NOT EXISTS fee_cents INTEGER');
    await pool.query('CREATE INDEX IF NOT EXISTS cp_transactions_retref ON cp_transactions(retref)');
    await pool.query('CREATE INDEX IF NOT EXISTS cp_transactions_orderid ON cp_transactions(orderid)');
  })().catch((e) => console.error('[cardpointe] table setup failed:', e.message));

  async function getConfig() {
    await ready;
    let db = {};
    try {
      const r = await pool.query('SELECT data FROM cp_config WHERE id = 1');
      db = (r.rows[0] && r.rows[0].data) || {};
    } catch (e) { console.error('[cardpointe] config read failed:', e.message); }
    const c = { envLocked: [] };
    for (const k of Object.keys(ENV_MAP)) {
      const envVal = process.env[ENV_MAP[k]];
      if (envVal) { c[k] = envVal.trim(); c.envLocked.push(k); } else c[k] = (db[k] || '').trim();
    }
    c.mode = ['demo', 'test', 'live'].includes((c.mode || '').toLowerCase()) ? c.mode.toLowerCase() : 'demo';
    c.terminalSite = c.terminalSite || c.site;
    c.surcharge = ['on', 'true', '1', 'yes'].includes(String(c.surcharge || '').toLowerCase());
    const rate = parseFloat(c.surchargeRate);
    c.surchargeRate = Number.isFinite(rate) && rate > 0 && rate <= 4 ? rate : 3;
    // Card sales use the surcharge MID while surcharging is on; refunds always use the sale's own MID
    c.saleMid = c.surcharge && c.surchargeMerchid ? c.surchargeMerchid : c.merchid;
    c.mids = [c.merchid, c.surchargeMerchid].filter((m, i, a) => m && a.indexOf(m) === i);
    c.gatewayReady = !!(c.site && c.merchid && c.gatewayUser && c.gatewayPass);
    c.terminalReady = !!(c.terminalSite && c.merchid && c.terminalKey);
    return c;
  }

  // Base URLs. CP_GATEWAY_BASE_URL / CP_TERMINAL_BASE_URL exist only for local testing against a mock.
  const gwBase = (c) => process.env.CP_GATEWAY_BASE_URL ||
    `https://${c.site}${c.mode === 'live' ? '' : '-uat'}.cardconnect.com/cardconnect/rest/`;
  const termBase = (c) => process.env.CP_TERMINAL_BASE_URL ||
    `https://${c.terminalSite}${c.mode === 'live' ? '' : '-uat'}.cardpointe.com/api/`;
  const gwAuth = (c) => 'Basic ' + Buffer.from(`${c.gatewayUser}:${c.gatewayPass}`).toString('base64');

  async function http(method, url, { headers = {}, body, timeoutMs = 30000 } = {}) {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { /* not JSON */ }
    return { status: res.status, ok: res.ok, headers: res.headers, json, text };
  }

  // ---------------------------------------------------------------- helpers
  const toCents = (v) => Math.round(parseFloat(v) * 100);
  const dollars = (cents) => (cents / 100).toFixed(2);
  function parseAmountCents(v, fallbackCents) {
    if (v === undefined || v === null || v === '') return fallbackCents;
    const s = String(v);
    return s.includes('.') ? Math.round(parseFloat(s) * 100) : parseInt(s, 10);
  }
  function maskAccount(d) {
    const acct = String(d.account || d.token || '');
    const last4 = acct.replace(/\D/g, '').slice(-4);
    return last4 ? '****' + last4 : 'card';
  }
  function sanitize(d) {
    if (!d || typeof d !== 'object') return d;
    const copy = { ...d };
    for (const k of ['token', 'singleUseToken', 'signature', 'account', 'emvTagData', 'receiptData']) delete copy[k];
    return copy;
  }
  const newOrderId = () => 'GH' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function insertTx(t) {
    try {
      const r = await pool.query(
        `INSERT INTO cp_transactions (kind,status,mode,orderid,retref,parent_retref,hsn,register,cashier,amount_cents,authcode,account,respcode,resptext,raw,merchid,fee_cents)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
        [t.kind, t.status, t.mode, t.orderid || null, t.retref || null, t.parent_retref || null, t.hsn || null,
          t.register || null, t.cashier || null, t.amount_cents || null, t.authcode || null, t.account || null,
          t.respcode || null, t.resptext || null, t.raw ? JSON.stringify(sanitize(t.raw)) : null,
          t.merchid || null, t.fee_cents == null ? null : t.fee_cents]);
      return r.rows[0].id;
    } catch (e) { console.error('[cardpointe] tx insert failed:', e.message); return null; }
  }
  async function updateTx(id, t) {
    if (!id) return;
    try {
      await pool.query(
        `UPDATE cp_transactions SET status=$2, retref=COALESCE($3,retref), authcode=$4, account=$5, respcode=$6,
           resptext=$7, raw=$8, amount_cents=COALESCE($9,amount_cents), fee_cents=COALESCE($10,fee_cents), updated_at=now() WHERE id=$1`,
        [id, t.status, t.retref || null, t.authcode || null, t.account || null, t.respcode || null,
          t.resptext || null, t.raw ? JSON.stringify(sanitize(t.raw)) : null, t.amount_cents || null,
          t.fee_cents == null ? null : t.fee_cents]);
    } catch (e) { console.error('[cardpointe] tx update failed:', e.message); }
  }

  // ---------------------------------------------------------------- Terminal API
  const sessions = new Map();   // hsn -> session key
  const busy = new Set();       // hsn values with a payment in progress on THIS server

  function terminalError(r, step) {
    const j = r.json || {};
    const code = j.errorCode;
    const raw = j.errorMessage || r.text || `HTTP ${r.status}`;
    let message;
    if (r.status === 401) message = 'CardPointe rejected the Terminal API key or merchant ID.';
    else if (r.status === 403) message = 'This terminal (HSN) is not boarded to this merchant ID.';
    else if (code === 7) message = 'The terminal is busy. Wait a few seconds, or press Cancel on the terminal, then try again.';
    else if (code === 8) message = 'Cancelled on the terminal.';
    else if (code === 1) message = 'The terminal is not connected to CardPointe. Check that it is powered on and has internet.';
    else if (code === 100) message = 'No terminals are boarded to this merchant ID.';
    else message = `Terminal error during ${step}: ${raw}`;
    const err = new Error(message);
    err.http = r.status; err.code = code; err.body = j;
    err.status = code === 7 ? 'busy' : code === 8 ? 'cancelled' : 'error';
    return err;
  }
  const termHeaders = (c, hsn) => {
    const h = { Authorization: c.terminalKey };
    if (hsn && sessions.get(hsn)) h['X-CardConnect-SessionKey'] = sessions.get(hsn);
    return h;
  };
  async function termConnect(c, hsn, mid) {
    const r = await http('POST', termBase(c) + 'v2/connect',
      { headers: termHeaders(c), body: { merchantId: mid || c.saleMid, hsn, force: true }, timeoutMs: 20000 });
    if (!r.ok) throw terminalError(r, 'connect');
    const key = (r.headers.get('x-cardconnect-sessionkey') || '').split(';')[0].trim();
    if (!key) throw new Error('The terminal connected but CardPointe returned no session key.');
    sessions.set(hsn, key);
    return key;
  }
  async function termDisconnect(c, hsn, mid) {
    if (!sessions.has(hsn)) return;
    try {
      await http('POST', termBase(c) + 'v2/disconnect',
        { headers: termHeaders(c, hsn), body: { merchantId: mid || c.saleMid, hsn }, timeoutMs: 10000 });
    } catch (_) { /* best effort */ }
    sessions.delete(hsn);
  }

  // Normalise a CardPointe auth response (from authCard or the Gateway)
  // With surcharging, `amount` in the response INCLUDES the surcharge and fee_amount is the surcharge.
  function normalizeAuth(d, requestedCents) {
    const respstat = d && d.respstat;
    const approvedCents = parseAmountCents(d && d.amount, requestedCents);
    let feeCents = 0;
    if (d && d.fee_amount != null && d.fee_amount !== '') feeCents = Math.max(0, toCents(d.fee_amount) || 0);
    else if (respstat === 'A' && approvedCents > requestedCents) feeCents = approvedCents - requestedCents;
    const feeType = String((d && d.fee_type) || '');
    return {
      status: respstat === 'A' ? 'approved' : respstat === 'B' ? 'retry' : 'declined',
      retref: d.retref || '', authcode: d.authcode || '', respcode: d.respcode || '',
      resptext: d.resptext || '', account: maskAccount(d), entrymode: d.entrymode || '',
      approvedCents, feeCents, feeType, surchargeWaived: /WAIVED/i.test(feeType), raw: d,
    };
  }

  // Outcome unknown (timeout / dropped connection): ask the Gateway what happened.
  async function recoverByOrderId(c, orderid, cents, mid) {
    mid = mid || c.saleMid;
    if (!c.gatewayReady) {
      return { status: 'unknown', message: `No answer from the terminal, and the Gateway credentials aren't set, so the result can't be checked automatically. Look up order ${orderid} in the CardPointe portal before re-running the card.` };
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await http('GET', `${gwBase(c)}inquireByOrderid/${encodeURIComponent(orderid)}/${mid}/1`,
          { headers: { Authorization: gwAuth(c) }, timeoutMs: 15000 });
        if (r.ok) {
          const list = Array.isArray(r.json) ? r.json : (r.json ? [r.json] : []);
          const hit = list.find((x) => x && x.respstat === 'A') || list[0];
          if (!hit || !hit.retref) return { status: 'declined', resptext: 'No charge was made', message: 'The terminal did not finish, and no charge was found. It is safe to try again.' };
          return normalizeAuth(hit, cents);
        }
      } catch (_) { /* retry */ }
      await sleep(2000);
    }
    // Still unknown → send a safety void so the customer is never charged for a sale we didn't record
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const v = await http('POST', gwBase(c) + 'voidByOrderId',
          { headers: { Authorization: gwAuth(c) }, body: { merchid: mid, orderid }, timeoutMs: 15000 });
        if (v.ok) break;
      } catch (_) { /* retry */ }
    }
    return { status: 'error', message: `No answer from CardPointe, so a safety void was sent for order ${orderid}. Check the CardPointe portal, then try the card again.` };
  }

  // ---------------------------------------------------------------- Gateway helpers
  async function gwInquire(c, retref, mid) {
    const r = await http('GET', `${gwBase(c)}inquire/${encodeURIComponent(retref)}/${mid || c.merchid}`,
      { headers: { Authorization: gwAuth(c) }, timeoutMs: 20000 });
    if (r.status === 401) throw new Error('CardPointe rejected the Gateway username/password.');
    if (!r.ok || !r.json) throw new Error(`Inquire failed (HTTP ${r.status}).`);
    return r.json;
  }
  async function gwPost(c, endpoint, body) {
    const r = await http('POST', gwBase(c) + endpoint, { headers: { Authorization: gwAuth(c) }, body, timeoutMs: 30000 });
    if (r.status === 401) throw new Error('CardPointe rejected the Gateway username/password.');
    if (!r.json) throw new Error(`${endpoint} failed (HTTP ${r.status}).`);
    return r.json;
  }

  // ---------------------------------------------------------------- security
  router.get('/health', async (req, res) => {
    const c = await getConfig();
    res.json({ ok: true, installed: true, mode: c.mode, keyRequired: !!process.env.POS_API_KEY });
  });
  router.use((req, res, next) => {
    const need = process.env.POS_API_KEY;
    if (!need || req.get('x-pos-key') === need) return next();
    res.status(401).json({ ok: false, status: 'error', message: 'Workstation key is missing or wrong (Settings → CardPointe → Workstation key).' });
  });

  // ---------------------------------------------------------------- config
  router.get('/config', async (req, res) => {
    const c = await getConfig();
    res.json({
      ok: true,
      config: {
        mode: c.mode, site: c.site, terminalSite: c.terminalSite === c.site ? '' : c.terminalSite, merchid: c.merchid,
        gatewayUserSet: !!c.gatewayUser, gatewayPassSet: !!c.gatewayPass,
        terminalKeySet: !!c.terminalKey, terminalKeyHint: c.terminalKey ? c.terminalKey.slice(-4) : '',
        surcharge: c.surcharge, surchargeMerchid: c.surchargeMerchid, surchargeRate: c.surchargeRate, saleMid: c.saleMid,
        envLocked: c.envLocked, keyRequired: !!process.env.POS_API_KEY,
        ready: { gateway: c.mode === 'demo' || c.gatewayReady, terminal: c.mode === 'demo' || c.terminalReady },
      },
    });
  });
  router.post('/config', async (req, res) => {
    await ready;
    const b = req.body || {};
    const r = await pool.query('SELECT data FROM cp_config WHERE id = 1');
    const data = (r.rows[0] && r.rows[0].data) || {};
    for (const k of ['site', 'terminalSite', 'merchid', 'surchargeMerchid']) {
      if (typeof b[k] === 'string') data[k] = b[k].trim();
    }
    if (b.surcharge !== undefined) data.surcharge = (b.surcharge === true || b.surcharge === 'on') ? 'on' : 'off';
    if (b.surchargeRate !== undefined && b.surchargeRate !== '') {
      const rate = parseFloat(b.surchargeRate);
      if (!Number.isFinite(rate) || rate <= 0 || rate > 4) return res.status(400).json({ ok: false, message: 'Surcharge rate should be a percent between 0 and 4 (e.g. 3).' });
      data.surchargeRate = String(rate);
    }
    if (typeof b.mode === 'string') {
      if (!['demo', 'test', 'live'].includes(b.mode)) return res.status(400).json({ ok: false, message: 'Mode must be demo, test or live.' });
      data.mode = b.mode;
    }
    for (const k of SECRET_KEYS) {            // blank = keep the saved value
      if (typeof b[k] === 'string' && b[k].trim()) data[k] = b[k].trim();
    }
    if (data.merchid && !/^\d{6,16}$/.test(data.merchid)) return res.status(400).json({ ok: false, message: 'Merchant ID should be digits only.' });
    if (data.surchargeMerchid && !/^\d{6,16}$/.test(data.surchargeMerchid)) return res.status(400).json({ ok: false, message: 'Surcharge MID should be digits only.' });
    if (data.surcharge === 'on' && !data.surchargeMerchid && !process.env.CP_SURCHARGE_MERCHID) return res.status(400).json({ ok: false, message: 'Enter the Surcharge MID before turning surcharging on.' });
    if (data.site && !/^[a-z0-9-]+$/i.test(data.site)) return res.status(400).json({ ok: false, message: 'Site should be just the site name (e.g. fts), not a full URL.' });
    if (data.terminalSite && !/^[a-z0-9-]+$/i.test(data.terminalSite)) return res.status(400).json({ ok: false, message: 'Terminal site should be just the site name, not a full URL.' });
    await pool.query(
      `INSERT INTO cp_config (id, data, updated_at) VALUES (1, $1, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [JSON.stringify(data)]);
    console.log(`[cardpointe] settings updated (mode=${data.mode || 'demo'}, surcharge=${data.surcharge || 'off'})`);
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------- terminals
  router.get('/terminals', async (req, res) => {
    const c = await getConfig();
    if (c.mode === 'demo') return res.json({ ok: true, terminals: ['DEMO-TERMINAL-1'] });
    if (!c.terminalReady) return res.status(400).json({ ok: false, message: 'Enter the Merchant ID, site and Terminal API key first.' });
    try {
      const r = await http('POST', termBase(c) + 'v2/listTerminals',
        { headers: termHeaders(c), body: { merchantId: c.saleMid }, timeoutMs: 20000 });
      if (!r.ok) throw terminalError(r, 'listTerminals');
      res.json({ ok: true, merchid: c.saleMid, terminals: (r.json && r.json.terminals) || [] });
    } catch (e) { res.status(502).json({ ok: false, message: e.message }); }
  });

  router.post('/terminal/test', async (req, res) => {
    const c = await getConfig();
    const hsn = String((req.body || {}).hsn || '').trim();
    if (c.mode === 'demo') return res.json({ ok: true, message: 'Demo mode — no real terminal contacted.' });
    if (!c.terminalReady) return res.status(400).json({ ok: false, message: 'Enter the Merchant ID, site and Terminal API key first.' });
    if (!hsn) return res.status(400).json({ ok: false, message: 'Enter the terminal HSN.' });
    if (busy.has(hsn)) return res.status(409).json({ ok: false, message: 'That terminal is in the middle of a payment.' });
    busy.add(hsn);
    try {
      await termConnect(c, hsn, c.saleMid);
      await http('POST', termBase(c) + 'v2/display', {
        headers: termHeaders(c, hsn), timeoutMs: 15000,
        body: { merchantId: c.saleMid, hsn, text: 'Green Hills POS connected' },
      });
      res.json({ ok: true, message: `Terminal ${hsn} connected on MID ${c.saleMid}${c.surcharge ? ' (surcharge MID)' : ''} — its screen should say "Green Hills POS connected".` });
    } catch (e) {
      res.status(502).json({ ok: false, message: e.message });
    } finally { await termDisconnect(c, hsn, c.saleMid); busy.delete(hsn); }
  });

  router.post('/terminal/cancel', async (req, res) => {
    const c = await getConfig();
    const hsn = String((req.body || {}).hsn || '').trim();
    if (c.mode === 'demo') { demoCancel.add(hsn || 'demo'); return res.json({ ok: true }); }
    if (!hsn) return res.status(400).json({ ok: false, message: 'No terminal HSN.' });
    try {
      const r = await http('POST', termBase(c) + 'v2/cancel',
        { headers: termHeaders(c, hsn), body: { merchantId: c.saleMid, hsn }, timeoutMs: 15000 });
      if (!r.ok) throw terminalError(r, 'cancel');
      res.json({ ok: true });
    } catch (e) { res.status(502).json({ ok: false, message: e.message }); }
  });

  // ---------------------------------------------------------------- SALE (card present)
  const demoCancel = new Set();
  router.post('/terminal/charge', async (req, res) => {
    const c = await getConfig();
    const b = req.body || {};
    const hsn = String(b.hsn || '').trim();
    const cents = toCents(b.amount);
    if (!Number.isFinite(cents) || cents <= 0) return res.status(400).json({ ok: false, status: 'error', message: 'Invalid amount.' });
    if (cents > MAX_CENTS) return res.status(400).json({ ok: false, status: 'error', message: 'Amount is over the $10,000 safety limit.' });
    const orderid = newOrderId();
    const keyed = b.keyed === true;   // phone order: cashier types the card number ON THE TERMINAL (authManual)
    const mid = c.saleMid;
    const base = { kind: keyed ? 'sale-keyed' : 'sale', mode: c.mode, orderid, hsn, register: b.register, cashier: b.cashier, amount_cents: cents, merchid: mid };

    // ---- DEMO: simulated terminal. Amounts ending in .13 decline (to test the decline screen).
    if (c.mode === 'demo') {
      const key = hsn || 'demo';
      if (busy.has(key)) return res.status(409).json({ ok: false, status: 'busy', message: 'This terminal is already processing a payment.' });
      busy.add(key); demoCancel.delete(key);
      const id = await insertTx({ ...base, status: 'pending' });
      try {
        for (let i = 0; i < 25 && !demoCancel.has(key); i++) await sleep(100);
        if (demoCancel.has(key)) {
          await updateTx(id, { status: 'cancelled', resptext: 'Cancelled' });
          return res.json({ ok: false, status: 'cancelled', orderid, mode: 'demo', message: 'Cancelled on the terminal.' });
        }
        if (cents % 100 === 13) {
          await updateTx(id, { status: 'declined', respcode: '05', resptext: 'Do not honor' });
          return res.json({ ok: false, status: 'declined', orderid, mode: 'demo', respcode: '05', resptext: 'Do not honor (demo decline)' });
        }
        const retref = String(Math.floor(1e11 + Math.random() * 9e11));
        const authcode = 'DEMO' + String(Math.floor(Math.random() * 99)).padStart(2, '0');
        // Demo surcharge: amounts ending in .37 act like a DEBIT card (surcharge waived)
        const debit = cents % 100 === 37;
        const fee = c.surcharge && !debit ? Math.round(cents * c.surchargeRate / 100) : 0;
        await updateTx(id, { status: 'approved', retref, authcode, account: '****1111', resptext: 'Approval', amount_cents: cents + fee, fee_cents: fee });
        return res.json({ ok: true, status: 'approved', orderid, mode: 'demo', retref, authcode, account: debit ? '****0010' : '****1111', amount: Number(dollars(cents + fee)),
          baseAmount: Number(dollars(cents)), surcharge: Number(dollars(fee)), surchargeWaived: c.surcharge && debit, merchid: mid,
          resptext: 'Approval', entrymode: keyed ? 'Keyed' : 'EMV Contactless' });
      } finally { busy.delete(key); demoCancel.delete(key); }
    }

    // ---- TEST / LIVE: real Integrated Terminal
    if (!c.terminalReady) return res.status(400).json({ ok: false, status: 'error', message: 'CardPointe terminal settings are incomplete (Merchant ID, site, Terminal API key).' });
    if (!hsn) return res.status(400).json({ ok: false, status: 'error', message: 'This register has no terminal HSN assigned (Settings → CardPointe).' });
    if (busy.has(hsn)) return res.status(409).json({ ok: false, status: 'busy', message: 'This terminal is already processing a payment.' });
    busy.add(hsn);
    const id = await insertTx({ ...base, status: 'pending' });
    let out;
    try {
      await termConnect(c, hsn, mid);
      let r = null;
      // v4 endpoints add the surcharge check + disclosure on the terminal; fall back to older versions if missing
      const post = async (paths) => {
        let resp = null;
        for (const p of paths) {
          resp = await http('POST', termBase(c) + p, { headers: termHeaders(c, hsn), timeoutMs: AUTH_TIMEOUT_MS, body: authBody });
          if (resp.status !== 404) return resp;
        }
        return resp;
      };
      let authBody;
      try {
        authBody = {
          merchantId: mid, hsn, amount: String(cents), orderId: orderid,
          capture: true, includeSignature: false, includeAmountDisplay: true, beep: true,
        };
        if (keyed) {
          // Keyed entry: the terminal prompts for card number, expiry, CVV and billing ZIP
          // (the billing ZIP is also what CardPointe needs to decide surcharging on a phone order)
          Object.assign(authBody, { includeAVS: true, includeCVV: true });
          r = await post(c.surcharge ? ['v4/authManual', 'v3/authManual', 'v2/authManual'] : ['v3/authManual', 'v2/authManual']);
        } else {
          Object.assign(authBody, { confirmAmount: true, clearDisplayDelay: 1500 });
          r = await post(c.surcharge ? ['v4/authCard', 'v3/authCard'] : ['v3/authCard']);
        }
      } catch (netErr) {
        console.warn(`[cardpointe] authCard no response for ${orderid}: ${netErr.message}`);
        r = null;
      }
      let result;
      if (r === null) {
        result = await recoverByOrderId(c, orderid, cents, mid);
      } else if (r.ok && r.json) {
        result = normalizeAuth(r.json, cents);
      } else {
        const j = r.json || {};
        if (j.authResponse) result = normalizeAuth(j.authResponse, cents);       // timed out AFTER the auth went through
        else if (j.errorCode === 1 || j.errorCode === 8) result = j.errorCode === 8
          ? { status: 'cancelled', message: 'Cancelled on the terminal.' }
          : await recoverByOrderId(c, orderid, cents, mid);
        else if (keyed && (r.status === 404 || r.status === 405)) result = { status: 'error', message: 'Keyed card entry is not available on this terminal or merchant account. Ask CardPointe to enable manual entry (authManual) for your MID and terminal.' };
        else { const e = terminalError(r, keyed ? 'keyed entry' : 'authCard'); result = { status: e.status, message: e.message }; }
      }

      // Partial approval (some prepaid/gift cards): never keep it — void and tell the cashier.
      if (result.status === 'approved' && result.approvedCents && result.approvedCents < cents) {
        try { if (c.gatewayReady) await gwPost(c, 'void', { merchid: mid, retref: result.retref }); } catch (_) { /* logged below */ }
        result = { ...result, status: 'declined', message: `The card only approved $${dollars(result.approvedCents)} of $${dollars(cents)} (partial approval), so it was voided. Use another card or split the payment.` };
      }

      const approved = result.status === 'approved';
      const fee = approved ? (result.feeCents || 0) : 0;
      const totalCents = approved ? Math.max(cents + fee, result.approvedCents || 0) : cents;
      await updateTx(id, {
        status: result.status, retref: result.retref, authcode: result.authcode, account: result.account,
        respcode: result.respcode, resptext: result.resptext || result.message, raw: result.raw,
        amount_cents: approved ? totalCents : null, fee_cents: approved ? fee : null,
      });
      out = {
        ok: approved, status: result.status, orderid, mode: c.mode, merchid: mid,
        retref: result.retref || '', authcode: result.authcode || '', account: result.account || '',
        respcode: result.respcode || '', resptext: result.resptext || '', message: result.message || '',
        amount: Number(dollars(totalCents)), baseAmount: Number(dollars(cents)), surcharge: Number(dollars(fee)),
        surchargeWaived: !!(c.surcharge && approved && !fee),
        entrymode: result.entrymode || (keyed ? 'Keyed' : ''),
      };
    } catch (e) {
      await updateTx(id, { status: e.status || 'error', resptext: e.message });
      out = { ok: false, status: e.status || 'error', orderid, message: e.message };
    } finally {
      await termDisconnect(c, hsn, mid);
      busy.delete(hsn);
    }
    res.json(out);
  });

  // ---------------------------------------------------------------- VOID / REFUND
  // Body: { retref, amount (dollars, optional = full), fullAmount (dollars), merchid (optional), cashier }
  // CardPointe requires refunds/voids to use the MID the sale ran on, so we find that MID first:
  // the one the register sent → the one in our audit table → each configured MID in turn.
  async function findSale(c, retref, hint) {
    const tried = [];
    const order = [];
    if (hint && c.mids.includes(hint)) order.push(hint);
    try {
      const r = await pool.query("SELECT merchid FROM cp_transactions WHERE retref=$1 AND merchid IS NOT NULL ORDER BY id LIMIT 1", [retref]);
      if (r.rows[0] && c.mids.includes(r.rows[0].merchid)) order.push(r.rows[0].merchid);
    } catch (_) { /* table may predate the merchid column */ }
    order.push(...c.mids);
    let lastErr = null;
    for (const mid of order) {
      if (tried.includes(mid)) continue;
      tried.push(mid);
      try {
        const inq = await gwInquire(c, retref, mid);
        if (inq && (inq.voidable || inq.refundable || inq.setlstat) && inq.respstat !== 'C') return { mid, inq };
      } catch (e) { lastErr = e; if (/username\/password/.test(e.message)) throw e; }
    }
    if (lastErr) throw lastErr;
    throw new Error(`CardPointe couldn't find charge ${retref} under MID ${tried.join(' or ')}.`);
  }

  router.post('/reverse', async (req, res) => {
    const c = await getConfig();
    const b = req.body || {};
    const retref = String(b.retref || '').trim();
    if (!retref) return res.status(400).json({ ok: false, status: 'error', message: 'Missing retref.' });
    const reqCents = b.amount ? toCents(b.amount) : null;
    if (reqCents !== null && (!Number.isFinite(reqCents) || reqCents <= 0)) return res.status(400).json({ ok: false, status: 'error', message: 'Invalid amount.' });

    if (c.mode === 'demo') {
      await insertTx({ kind: 'void', status: 'approved', mode: 'demo', parent_retref: retref, amount_cents: reqCents, cashier: b.cashier, resptext: 'Approval', merchid: b.merchid || c.saleMid });
      return res.json({ ok: true, status: 'approved', kind: 'void', retref: String(Math.floor(1e11 + Math.random() * 9e11)), amount: reqCents ? Number(dollars(reqCents)) : (b.fullAmount ? Number(b.fullAmount) : null), message: 'Demo — nothing sent to CardPointe.' });
    }
    if (!c.gatewayReady) return res.status(400).json({ ok: false, status: 'error', message: 'Gateway username/password are not set, so refunds can\'t be sent.' });

    try {
      const { mid, inq } = await findSale(c, retref, String(b.merchid || '').trim());
      const origCents = parseAmountCents(inq.amount, b.fullAmount ? toCents(b.fullAmount) : null);
      const full = reqCents === null || (origCents && reqCents >= origCents);
      let kind, resp;
      if (inq.voidable === 'Y' && (full || inq.setlstat === 'Authorized')) {
        kind = 'void';
        resp = await gwPost(c, 'void', full ? { merchid: mid, retref } : { merchid: mid, retref, amount: dollars(reqCents) });
      } else if (inq.refundable === 'Y') {
        kind = 'refund';
        resp = await gwPost(c, 'refund', full ? { merchid: mid, retref } : { merchid: mid, retref, amount: dollars(reqCents) });
      } else if (inq.voidable === 'Y' && !full) {
        return res.status(409).json({ ok: false, status: 'error', message: 'This charge hasn\'t settled yet, so CardPointe only allows a FULL void today. Either void the full amount and re-ring the sale, or do the partial refund tomorrow after the nightly batch.' });
      } else {
        return res.status(409).json({ ok: false, status: 'error', message: `CardPointe says this charge can't be voided or refunded right now (status: ${inq.setlstat || 'unknown'}).` });
      }
      const approved = resp.respstat === 'A';
      // What actually went back to the card. A void response reports 0.00, so use what we asked for;
      // a refund response reports the refunded total (including any surcharge CardPointe returned).
      const askedCents = full ? origCents : reqCents;
      let backCents = askedCents;
      if (kind === 'refund') { const rc = parseAmountCents(resp.amount, null); if (rc && rc > 0) backCents = rc; }
      const feeBack = resp.fee_amount != null && resp.fee_amount !== '' ? Math.abs(toCents(resp.fee_amount) || 0) : null;
      await insertTx({
        kind, status: approved ? 'approved' : 'declined', mode: c.mode, retref: resp.retref, parent_retref: retref,
        amount_cents: backCents, cashier: b.cashier, authcode: resp.authcode,
        respcode: resp.respcode, resptext: resp.resptext, raw: resp, merchid: mid, fee_cents: feeBack,
      });
      res.json({
        ok: approved, status: approved ? 'approved' : 'declined', kind, retref: resp.retref || '', merchid: mid,
        amount: backCents ? Number(dollars(backCents)) : null, surcharge: feeBack != null ? Number(dollars(feeBack)) : null,
        resptext: resp.resptext || '', message: approved ? '' : `${kind === 'void' ? 'Void' : 'Refund'} declined: ${resp.resptext || 'unknown reason'}`,
      });
    } catch (e) {
      res.status(502).json({ ok: false, status: 'error', message: e.message });
    }
  });

  // ---------------------------------------------------------------- lookups / audit
  router.get('/inquire/:retref', async (req, res) => {
    const c = await getConfig();
    if (c.mode === 'demo') return res.json({ ok: true, demo: true });
    if (!c.gatewayReady) return res.status(400).json({ ok: false, message: 'Gateway credentials not set.' });
    try { res.json({ ok: true, result: sanitize((await findSale(c, req.params.retref, String(req.query.merchid || ''))).inq) }); }
    catch (e) { res.status(502).json({ ok: false, message: e.message }); }
  });
  router.get('/transactions', async (req, res) => {
    await ready;
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
    const r = await pool.query(
      `SELECT id, created_at, kind, status, mode, orderid, retref, parent_retref, hsn, register, cashier,
              amount_cents, fee_cents, merchid, authcode, account, respcode, resptext
       FROM cp_transactions ORDER BY id DESC LIMIT $1`, [limit]);
    res.json({ ok: true, transactions: r.rows });
  });

  app.use('/api/cp', router);
  console.log('[cardpointe] payment routes mounted at /api/cp');
  return router;
};
