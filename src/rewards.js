// ===========================================================================
// RYLI Rewards — host referral program backend (Phase 1)
// ---------------------------------------------------------------------------
// Fully isolated from the live-show pipeline: this is website + Worker + Polar
// only. The desktop app merely OPENS /rewards in a popup and DISPLAYS what this
// returns — it can never interrupt a stream.
//
// What this does:
//   • Mints a unique, host-chosen Polar discount CODE (25% off the referred
//     viewer's first month — a better deal than the standard 20% preset, which
//     is also what attributes the signup to the host).
//   • Captures referrals from Polar's webhook when a referred viewer's FIRST
//     payment clears, holding each "pending" for a 15-day clawback window.
//   • Runs the reward engine: every 2 CONFIRMED signups = 1 free month; gift-
//     card milestones at 5 / 10 / 20 confirmed signups.
//   • Free months either auto-apply to the host's next Polar bill (when
//     REWARDS_AUTO_GRANT='1') or alert the founder to apply by hand (Phase-1
//     default, so the first few are watched). Gift-card tiers always alert the
//     founder by email (manual fulfillment, no money leaves automatically).
//
// Secrets (Worker secrets, never in the app or any file):
//   POLAR_OAT          existing read token (license_keys:read) — license→customer
//   POLAR_WRITE_OAT    new token (discounts rw + subscriptions rw)
//   POLAR_WEBHOOK_SECRET  Standard-Webhooks signing secret (whsec_…)
//   RESEND_KEY / SUPPORT_TO / SUPPORT_FROM  founder email (reused from support)
//   ADMIN_TOKEN        existing admin token (reused for the rewards admin page)
//   REWARDS_AUTO_GRANT '1' flips free-month auto-apply on (Phase 2)
// ===========================================================================

const POLAR_ORG_ID = '9c6abd6b-a3d9-4de9-a0c2-02558b6c03aa';
const POLAR_VERSION = '2026-10';
const POLAR_API = 'https://api.polar.sh/v1';

// --- program config (single source of truth; the page reads this via /api/rewards)
const REFERRAL_BASIS_POINTS = 2500;              // 25% off first month
const FREE_MONTH_EVERY = 2;                      // every 2 confirmed signups = 1 month
const CLAWBACK_MS = 15 * 24 * 60 * 60 * 1000;    // 15-day hold before a signup counts
// Gift-card climb: a single escalating cash reward. The host racks up confirmed
// signups and can cash out at any UNLOCKED rung (picking which store), or keep
// climbing for a bigger one. Claiming consumes their progress and resets the
// climb to $0 (free months are separate and never reset). Caps at $200.
const RUNGS = [
  { amount: 25, count: 5, gem: 'bronze' },
  { amount: 50, count: 8, gem: 'bronze' },
  { amount: 100, count: 12, gem: 'gold' },
  { amount: 150, count: 16, gem: 'gold' },
  { amount: 200, count: 20, gem: 'diamond' },
];
const RUNG_AMOUNTS = new Set(RUNGS.map((r) => r.amount));

const CODE_RE = /^[A-Z0-9]{3,24}$/;
const RESERVED_CODES = new Set([
  'ADMIN', 'RYLI', 'RYLIPRO', 'TEST', 'POLAR', 'SUPPORT', 'HELP', 'REFUND',
  'FREE', 'NULL', 'UNDEFINED', 'SYSTEM', 'ROOT', 'STAFF', 'MOD', 'OFFICIAL',
]);
// Modest block list — blocks the obvious; the admin view also shows every code.
const BANNED_FRAGMENTS = [
  'FUCK', 'SHIT', 'CUNT', 'NIGG', 'FAGG', 'RAPE', 'NAZI', 'KKK', 'SLUT',
  'WHORE', 'DICK', 'COCK', 'PUSS', 'BITCH', 'PORN', 'SEX', 'KILL',
];

// --- small helpers ---------------------------------------------------------
function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
const hostKey = (cid) => `rw:host:${cid}`;
const codeKey = (code) => `rw:code:${code}`;
const discKey = (id) => `rw:disc:${id}`;
const licKey = (lic) => `rw:lic:${lic}`;
const subKey = (sid) => `rw:sub:${sid}`;

async function kvGet(env, key) {
  try { const r = await env.USAGE_KV.get(key); return r ? JSON.parse(r) : null; } catch { return null; }
}
async function kvPut(env, key, val, opts) {
  try { await env.USAGE_KV.put(key, JSON.stringify(val), opts); return true; } catch { return false; }
}

function shareUrl(code) { return `ryli.app/?code=${code}`; }

function publicConfig() {
  return {
    referralPercent: REFERRAL_BASIS_POINTS / 100,
    freeMonthEvery: FREE_MONTH_EVERY,
    clawbackDays: Math.round(CLAWBACK_MS / 86400000),
    rungs: RUNGS.map((r) => ({ amount: r.amount, count: r.count, gem: r.gem })),
  };
}

// --- Polar REST ------------------------------------------------------------
async function polar(env, method, path, token, body) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Polar-Version': POLAR_VERSION };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`${POLAR_API}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch (e) {
    return { ok: false, status: 0, data: null, error: String(e && e.message || e) };
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { ok: res.ok, status: res.status, data };
}

// Resolve a license key → Polar customer id. The List License Keys endpoint has
// no key/customer filter (same limitation handleCheckoutLicense documents), so
// this scans granted keys for the matching key string. Cached per license key.
async function resolveCustomer(env, licenseKey) {
  if (!licenseKey) return null;
  const cached = await kvGet(env, licKey(licenseKey));
  if (cached && cached.customerId) return cached.customerId;
  const oat = env.POLAR_OAT;
  if (!oat) return null;
  let page = 1;
  for (;;) {
    const r = await polar(env, 'GET', `/license-keys/?organization_id=${POLAR_ORG_ID}&status=granted&page=${page}&limit=100`, oat);
    if (!r.ok || !r.data) return null;
    for (const k of (r.data.items || [])) {
      if (k.key === licenseKey) {
        await kvPut(env, licKey(licenseKey), { customerId: k.customer_id }, { expirationTtl: 60 * 60 * 24 * 7 });
        return k.customer_id;
      }
    }
    const maxPage = (r.data.pagination && r.data.pagination.max_page) || 1;
    if (page >= maxPage) break;
    page++;
  }
  return null;
}

// --- identity --------------------------------------------------------------
// Normal hosts are identified by their Polar license key. The DEV BUILD
// (WHATBOT_DEV) also sends ?dev=<REWARDS_DEV_TOKEN>; a matching token yields a
// SANDBOXED 'dev:<install>' identity so the founder can iterate on the real UI
// without paying for their own app. A dev identity never maps to a real
// customer, never mints a real Polar discount, and never emails the founder —
// so the token is harmless even if it leaked (worst case: someone pokes a
// throwaway dev record).
function paramsFromUrl(url) {
  return { license: (url.searchParams.get('license') || '').trim(), install: (url.searchParams.get('install') || '').trim(), dev: (url.searchParams.get('dev') || '').trim() };
}
function paramsFromBody(body) {
  return { license: String((body && body.license) || '').trim(), install: String((body && body.install) || '').trim(), dev: String((body && body.dev) || '').trim() };
}
function isDevId(cid) { return typeof cid === 'string' && cid.indexOf('dev:') === 0; }
async function resolveIdentity(env, p) {
  if (p.dev && env.REWARDS_DEV_TOKEN && p.dev === env.REWARDS_DEV_TOKEN) {
    return { customerId: 'dev:' + (p.install || 'anon'), isDev: true };
  }
  const cid = await resolveCustomer(env, p.license);
  return { customerId: cid, isDev: false };
}

// --- code validation -------------------------------------------------------
function normalizeCode(raw) { return String(raw || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase(); }
function codeReason(code) {
  if (!CODE_RE.test(code)) return 'format';
  if (RESERVED_CODES.has(code)) return 'reserved';
  for (const f of BANNED_FRAGMENTS) if (code.includes(f)) return 'reserved';
  return null;
}
// Available unless some OTHER host already owns it.
async function codeAvailable(env, code, selfCustomerId) {
  const rec = await kvGet(env, codeKey(code));
  if (rec && rec.customerId && rec.customerId !== selfCustomerId) return false;
  return true;
}

function cleanHandles(input) {
  const arr = Array.isArray(input) ? input : [];
  const out = [];
  for (const h of arr) {
    const platform = String((h && h.platform) || '').slice(0, 24) || 'Other';
    let handle = String((h && h.handle) || '').trim().slice(0, 48).replace(/^@+/, '');
    if (!handle) continue;
    out.push({ platform, handle });
    if (out.length >= 8) break;
  }
  return out;
}

// --- bank math (lazy, time-based clawback confirmation) --------------------
export function computeBank(host) {
  const now = Date.now();
  const refs = (host.referrals || []).filter((r) => r.status !== 'refunded');
  let confirmed = 0, pending = 0;
  for (const r of refs) {
    if (now - (r.firstPaidAt || 0) >= CLAWBACK_MS) confirmed++;
    else pending++;
  }
  const freeMonthsEarned = Math.floor(confirmed / FREE_MONTH_EVERY);
  const toNextMonth = FREE_MONTH_EVERY - (confirmed % FREE_MONTH_EVERY || FREE_MONTH_EVERY);

  // Gift-card climb: effective progress is confirmed minus whatever a prior claim consumed.
  const giftProgress = Math.max(0, confirmed - (host.giftBaseline || 0));
  let unlockedAmount = 0;
  const rungs = RUNGS.map((r) => {
    const unlocked = giftProgress >= r.count;
    if (unlocked) unlockedAmount = r.amount;
    return { amount: r.amount, count: r.count, gem: r.gem, unlocked };
  });
  const nextRung = RUNGS.find((r) => giftProgress < r.count) || null;

  return {
    confirmed, pending,
    freeMonthsEarned,
    freeMonthsGranted: host.freeMonthsGranted || 0,
    toNextMonth: confirmed % FREE_MONTH_EVERY === 0 ? FREE_MONTH_EVERY : toNextMonth,
    giftProgress,
    unlockedAmount,
    nextRung: nextRung ? { amount: nextRung.amount, count: nextRung.count, need: nextRung.count - giftProgress } : null,
    rungs,
    lastClaim: (host.giftClaims && host.giftClaims.length) ? host.giftClaims[host.giftClaims.length - 1] : null,
  };
}

// --- founder email (reuses the support Resend path) ------------------------
async function alertFounder(env, subject, text) {
  if (!env.RESEND_KEY) { console.warn('rewards alert (no RESEND_KEY):', subject); return; }
  const to = env.SUPPORT_TO || 'hello@ryliapp.com';
  const from = env.SUPPORT_FROM || 'RYLI Rewards <onboarding@resend.dev>';
  try {
    const rr = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text }),
    });
    if (!rr.ok) console.error('rewards resend failed:', rr.status, (await rr.text()).slice(0, 200));
  } catch (e) { console.error('rewards resend threw:', e && (e.message || String(e))); }
}

function handleList(host) {
  return (host.handles || []).map((h) => `@${h.handle} (${h.platform})`).join(', ') || '(none)';
}

// ===========================================================================
// Reward engine — processes one host: confirms matured referrals, applies/
// alerts free months, alerts new milestones. Idempotent; safe to re-run.
// ===========================================================================
export async function processHost(env, customerId) {
  const host = await kvGet(env, hostKey(customerId));
  if (!host) return;
  const isDev = isDevId(customerId); // dev test identity → never email the founder
  const bank = computeBank(host);
  let changed = false;

  // --- free months -------------------------------------------------------
  host.freeMonthsProcessed = host.freeMonthsProcessed || 0;
  host.freeMonthsGranted = host.freeMonthsGranted || 0;
  const autoGrant = env.REWARDS_AUTO_GRANT === '1';
  while (host.freeMonthsProcessed < bank.freeMonthsEarned) {
    if (autoGrant) {
      const r = await applyFreeMonth(env, customerId);
      if (r === 'retry') break; // leave for the next run (e.g. Polar 409 pending update)
      host.freeMonthsProcessed++;
      if (r === 'applied') host.freeMonthsGranted++;
      changed = true;
      if (!isDev) await alertFounder(env, `RYLI Rewards: free month ${r} for ${handleList(host)}`,
        `Host ${handleList(host)} (customer ${customerId}) earned free month #${host.freeMonthsProcessed}.\nApply result: ${r}.\nConfirmed signups: ${bank.confirmed}.`);
    } else {
      host.freeMonthsProcessed++;
      changed = true;
      if (!isDev) await alertFounder(env, `RYLI Rewards: APPLY a free month for ${handleList(host)}`,
        `Host ${handleList(host)} (customer ${customerId}) earned free month #${host.freeMonthsProcessed} (${bank.confirmed} confirmed signups).\n\nAuto-grant is OFF — apply a 100%-off "once" discount to their next Polar bill by hand, then flip REWARDS_AUTO_GRANT=1 when you're ready to automate.`);
    }
  }

  // Gift-card rewards are CLAIM-driven (see handleClaim) — the founder is emailed
  // when the host actually cashes out a rung, not when they merely reach one.

  if (changed) { host.updatedAt = Date.now(); await kvPut(env, hostKey(customerId), host); }
}

// Apply ONE free month to the host's active subscription. Returns
// 'applied' | 'retry' | 'skip'. Never throws.
async function applyFreeMonth(env, customerId) {
  const wtok = env.POLAR_WRITE_OAT;
  if (!wtok) return 'retry';
  // find an active subscription for this customer
  const list = await polar(env, 'GET', `/subscriptions/?organization_id=${POLAR_ORG_ID}&customer_id=${customerId}&active=true&limit=10`, wtok);
  if (!list.ok || !list.data) return 'retry';
  const sub = (list.data.items || []).find((s) => s.status === 'active' && !s.cancel_at_period_end);
  if (!sub) return 'skip';
  // create a one-off 100%-off discount
  const disc = await polar(env, 'POST', '/discounts/', wtok, {
    type: 'percentage', name: `RYLI free month`, duration: 'once', basis_points: 10000,
    metadata: { ryli_freemonth: '1', host: customerId },
  });
  if (!disc.ok || !disc.data || !disc.data.id) return 'retry';
  // apply it to the next cycle
  const patch = await polar(env, 'PATCH', `/subscriptions/${sub.id}`, wtok, { discount_id: disc.data.id });
  if (patch.ok) return 'applied';
  if (patch.status === 409) return 'retry'; // a prior free month is still pending
  if (patch.status === 403) return 'skip';  // canceled / inactive
  return 'retry';
}

// ===========================================================================
// Webhook (Standard Webhooks verification, Web Crypto only)
// ===========================================================================
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function verifyWebhook(rawBody, headers, secret) {
  const id = headers.get('webhook-id');
  const ts = headers.get('webhook-timestamp');
  const sigHeader = headers.get('webhook-signature');
  if (!id || !ts || !sigHeader || !secret) return false;
  const now = Math.floor(Date.now() / 1000);
  const t = parseInt(ts, 10);
  if (!Number.isFinite(t) || Math.abs(now - t) > 300) return false; // 5-min tolerance
  const base = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  let keyBytes;
  try { keyBytes = Uint8Array.from(atob(base), (c) => c.charCodeAt(0)); } catch { return false; }
  let key;
  try {
    key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  } catch { return false; }
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${rawBody}`)));
  let expected = '';
  try { expected = btoa(String.fromCharCode(...mac)); } catch { return false; }
  const provided = sigHeader.split(' ').map((s) => s.split(',')[1]).filter(Boolean);
  return provided.some((s) => timingSafeEqual(s, expected));
}

export async function handleWebhook(request, env, ctx) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const raw = await request.text();
  const ok = await verifyWebhook(raw, request.headers, env.POLAR_WEBHOOK_SECRET);
  if (!ok) return new Response('invalid signature', { status: 403 });
  let evt;
  try { evt = JSON.parse(raw); } catch { return new Response('bad json', { status: 400 }); }
  // Respond fast (Polar wants <2s); do the work after responding.
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(processEvent(env, evt).catch((e) => console.error('rewards webhook work failed:', e && (e.message || String(e)))));
  } else {
    await processEvent(env, evt).catch((e) => console.error('rewards webhook work failed:', e && (e.message || String(e))));
  }
  return new Response('ok', { status: 202 });
}

async function processEvent(env, evt) {
  const type = evt && evt.type;
  const data = (evt && evt.data) || {};
  if (type === 'order.paid') {
    if (data.billing_reason === 'subscription_create') await creditReferral(env, data);
    return;
  }
  if (type === 'order.refunded') {
    const subId = data.subscription_id || (data.subscription && data.subscription.id);
    if (subId) await clawback(env, subId, true);
    return;
  }
  if (type === 'subscription.canceled' || type === 'subscription.revoked') {
    // Only claws back if the referral is still PENDING (churned before it counted).
    if (data.id) await clawback(env, data.id, false);
    return;
  }
  // subscription.active and everything else: ignore (order.paid is the credit trigger).
}

// Credit a referral on the host whose code the new subscriber used.
export async function creditReferral(env, order) {
  const subId = order.subscription_id || (order.subscription && order.subscription.id);
  if (!subId) return;
  if (await kvGet(env, subKey(subId))) return; // already credited (webhook retry)

  // Figure out which code was used → which host owns it.
  let code = (order.discount && order.discount.code) ? String(order.discount.code).toUpperCase() : null;
  let owner = null;
  if (!code && order.discount_id) {
    const d = await kvGet(env, discKey(order.discount_id));
    if (d) { owner = d; code = d.code; }
  }
  if (!code) {
    // Order didn't carry the discount — read the subscription to get it.
    const sub = await polar(env, 'GET', `/subscriptions/${subId}`, env.POLAR_WRITE_OAT);
    const s = sub.ok ? sub.data : null;
    if (s && s.discount && s.discount.code) code = String(s.discount.code).toUpperCase();
    else if (s && s.discount_id) { const d = await kvGet(env, discKey(s.discount_id)); if (d) { owner = d; code = d.code; } }
  }
  if (!code) return; // no referral code used (standard 20% or none)

  const rec = owner || await kvGet(env, codeKey(code));
  if (!rec || !rec.customerId) return; // not one of our codes
  const hostCustomerId = rec.customerId;
  const host = await kvGet(env, hostKey(hostCustomerId));
  if (!host) return;

  host.referrals = host.referrals || [];
  host.referrals.push({
    sub: subId,
    referred: order.customer_id || (order.customer && order.customer.id) || null,
    firstPaidAt: Date.now(),
    status: 'active',
  });
  host.updatedAt = Date.now();
  await kvPut(env, hostKey(hostCustomerId), host);
  await kvPut(env, subKey(subId), { host: hostCustomerId, code, status: 'active' });
  // (Rewards aren't granted here — they need the 15-day confirmation; the daily
  //  cron + the host's own page loads process them once matured.)
  await processHost(env, hostCustomerId);
}

// Un-count a referral. refund=true always; churn only if still pending.
export async function clawback(env, subId, isRefund) {
  const map = await kvGet(env, subKey(subId));
  if (!map || !map.host) return;
  const host = await kvGet(env, hostKey(map.host));
  if (!host) return;
  const ref = (host.referrals || []).find((r) => r.sub === subId);
  if (!ref || ref.status === 'refunded') return;
  const stillPending = Date.now() - (ref.firstPaidAt || 0) < CLAWBACK_MS;
  if (!isRefund && !stillPending) return; // a confirmed, kept first month survives a later cancel
  ref.status = 'refunded';
  host.updatedAt = Date.now();
  await kvPut(env, hostKey(map.host), host);
  map.status = 'refunded';
  await kvPut(env, subKey(subId), map);
}

// ===========================================================================
// HTTP endpoints (same-origin fetch from /rewards — no CORS needed)
// ===========================================================================

// GET /api/rewards?license=&install=&pro=
export async function handleGet(request, env) {
  const url = new URL(request.url);
  const { customerId, isDev } = await resolveIdentity(env, paramsFromUrl(url));
  if (!customerId) return jsonResponse({ ok: true, eligible: false, reason: 'need_pro', config: publicConfig() });
  const host = await kvGet(env, hostKey(customerId));
  if (!host) {
    return jsonResponse({ ok: true, eligible: true, enrolled: false, isDev, config: publicConfig() });
  }
  // Opportunistically process on load so a host who checks back sees progress apply.
  await processHost(env, customerId);
  const fresh = await kvGet(env, hostKey(customerId)) || host;
  return jsonResponse({
    ok: true, eligible: true, enrolled: true, isDev,
    code: fresh.code, shareUrl: shareUrl(fresh.code),
    handles: fresh.handles || [],
    bank: computeBank(fresh),
    config: publicConfig(),
  });
}

// GET /api/rewards/check-code?code=&license=
export async function handleCheckCode(request, env) {
  const url = new URL(request.url);
  const code = normalizeCode(url.searchParams.get('code'));
  const reason = codeReason(code);
  if (reason) return jsonResponse({ ok: true, available: false, reason });
  const self = (await resolveIdentity(env, paramsFromUrl(url))).customerId;
  const avail = await codeAvailable(env, code, self);
  return jsonResponse({ ok: true, available: avail, reason: avail ? null : 'taken' });
}

// GET /api/rewards/resolve-code?code=XXXX — is this a live referral code, and
// whose? The marketing site calls this to confirm a share-link code and show
// the "a friend sent you 25% off" banner. Public (no identity needed); only
// ever returns the host's public handle, never anything private.
export async function handleResolveCode(request, env) {
  const url = new URL(request.url);
  const code = normalizeCode(url.searchParams.get('code'));
  if (!code) return jsonResponse({ ok: true, valid: false });
  const rec = await kvGet(env, codeKey(code));
  if (!rec || !rec.customerId) return jsonResponse({ ok: true, valid: false });
  const host = await kvGet(env, hostKey(rec.customerId));
  const handle = host && host.handles && host.handles[0] ? host.handles[0].handle : null;
  return jsonResponse({ ok: true, valid: true, handle, percent: REFERRAL_BASIS_POINTS / 100 });
}

// POST /api/rewards/enroll  { license, code, handles:[{platform,handle}] }
export async function handleEnroll(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body; try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
  const code = normalizeCode(body && body.code);
  const handles = cleanHandles(body && body.handles);

  const reason = codeReason(code);
  if (reason) return jsonResponse({ ok: false, reason }, 400);
  if (handles.length < 1) return jsonResponse({ ok: false, reason: 'need_handle' }, 400);

  const { customerId, isDev } = await resolveIdentity(env, paramsFromBody(body));
  if (!customerId) return jsonResponse({ ok: false, reason: 'need_pro' }, 403);

  const existing = await kvGet(env, hostKey(customerId));
  if (existing) {
    // already enrolled — treat as a handles update, keep their code
    existing.handles = handles;
    existing.updatedAt = Date.now();
    await kvPut(env, hostKey(customerId), existing);
    return jsonResponse({ ok: true, code: existing.code, shareUrl: shareUrl(existing.code), handles, bank: computeBank(existing), config: publicConfig() });
  }

  if (!(await codeAvailable(env, code, customerId))) return jsonResponse({ ok: false, reason: 'taken' }, 409);

  const discountId = await mintDiscount(env, code, isDev);
  if (!discountId) return jsonResponse({ ok: false, reason: 'polar_error' }, 502);

  const host = {
    customerId, code, discountId, handles,
    referrals: [], giftClaims: [], giftBaseline: 0,
    freeMonthsProcessed: 0, freeMonthsGranted: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  await kvPut(env, hostKey(customerId), host);
  await kvPut(env, codeKey(code), { customerId, discountId });
  await kvPut(env, discKey(discountId), { customerId, code });
  return jsonResponse({ ok: true, code, shareUrl: shareUrl(code), handles, bank: computeBank(host), config: publicConfig() });
}

// POST /api/rewards/code  { license, code }  — change the code
export async function handleSetCode(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body; try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
  const code = normalizeCode(body && body.code);
  const reason = codeReason(code);
  if (reason) return jsonResponse({ ok: false, reason }, 400);

  const { customerId, isDev } = await resolveIdentity(env, paramsFromBody(body));
  if (!customerId) return jsonResponse({ ok: false, reason: 'need_pro' }, 403);
  const host = await kvGet(env, hostKey(customerId));
  if (!host) return jsonResponse({ ok: false, reason: 'not_enrolled' }, 404);
  if (code === host.code) return jsonResponse({ ok: true, code, shareUrl: shareUrl(code) });
  if (!(await codeAvailable(env, code, customerId))) return jsonResponse({ ok: false, reason: 'taken' }, 409);

  const discountId = await mintDiscount(env, code, isDev);
  if (!discountId) return jsonResponse({ ok: false, reason: 'polar_error' }, 502);

  const oldCode = host.code;
  const oldDiscount = host.discountId;
  host.code = code; host.discountId = discountId; host.updatedAt = Date.now();
  await kvPut(env, hostKey(customerId), host);
  await kvPut(env, codeKey(code), { customerId, discountId });
  await kvPut(env, discKey(discountId), { customerId, code });
  // retire the old pointers (the old Polar discount is left inactive, harmless)
  if (oldCode) { try { await env.USAGE_KV.delete(codeKey(oldCode)); } catch { /* best effort */ } }
  if (oldDiscount) await archiveDiscount(env, oldDiscount);
  return jsonResponse({ ok: true, code, shareUrl: shareUrl(code) });
}

// POST /api/rewards/handles  { license, handles }
export async function handleHandles(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body; try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
  const handles = cleanHandles(body && body.handles);
  if (handles.length < 1) return jsonResponse({ ok: false, reason: 'need_handle' }, 400);
  const { customerId } = await resolveIdentity(env, paramsFromBody(body));
  if (!customerId) return jsonResponse({ ok: false, reason: 'need_pro' }, 403);
  const host = await kvGet(env, hostKey(customerId));
  if (!host) return jsonResponse({ ok: false, reason: 'not_enrolled' }, 404);
  host.handles = handles; host.updatedAt = Date.now();
  await kvPut(env, hostKey(customerId), host);
  return jsonResponse({ ok: true, handles });
}

// POST /api/rewards/claim  { license, amount, store }  — cash out an unlocked rung
export async function handleClaim(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body; try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
  const amount = parseInt(body && body.amount, 10);
  const store = String((body && body.store) || '').trim().slice(0, 60);
  if (!RUNG_AMOUNTS.has(amount) || !store) return jsonResponse({ ok: false, reason: 'bad_request' }, 400);
  const { customerId, isDev } = await resolveIdentity(env, paramsFromBody(body));
  if (!customerId) return jsonResponse({ ok: false, reason: 'need_pro' }, 403);
  const host = await kvGet(env, hostKey(customerId));
  if (!host) return jsonResponse({ ok: false, reason: 'not_enrolled' }, 404);
  const bank = computeBank(host);
  if (amount > bank.unlockedAmount) return jsonResponse({ ok: false, reason: 'not_unlocked' }, 400);

  host.giftClaims = host.giftClaims || [];
  host.giftClaims.push({ amount, store, at: Date.now(), progress: bank.giftProgress });
  // Reset the climb: consume the host's current confirmed signups toward this cash-out
  // so their gift ladder starts fresh. Lifetime confirmed (and free months) are untouched.
  host.giftBaseline = bank.confirmed;
  host.updatedAt = Date.now();
  await kvPut(env, hostKey(customerId), host);
  const email = isDev ? null : await fetchCustomerEmail(env, customerId);
  if (!isDev) await alertFounder(env, `RYLI Rewards: CUT A CARD — $${amount} ${store} for ${handleList(host)}`,
    `Host ${handleList(host)} (customer ${customerId}) cashed out a $${amount} ${store} gift card (reached $${bank.unlockedAmount} at ${bank.giftProgress} climb signups).\nCode: ${host.code} · Lifetime confirmed signups: ${bank.confirmed}.\n\n>> Send the $${amount} ${store} gift card to: ${email || '(email unavailable — look up the customer in Polar)'} <<`);
  return jsonResponse({ ok: true, bank: computeBank(host) });
}

// POST /api/rewards/dev-sim  { install, dev, action? }  — DEV ONLY.
// Adds a confirmed test referral (or resets) so the founder can watch the board
// and gem tiers fill up without real signups. Requires the dev token and refuses
// any non-dev identity, so it can never touch a real host's numbers.
export async function handleDevSim(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body; try { body = await request.json(); } catch { body = {}; }
  const { customerId, isDev } = await resolveIdentity(env, paramsFromBody(body));
  if (!isDev || !customerId) return new Response('Not found', { status: 404 });
  const host = await kvGet(env, hostKey(customerId));
  if (!host) return jsonResponse({ ok: false, reason: 'not_enrolled' }, 404);
  const action = String((body && body.action) || 'add');
  if (action === 'reset') {
    host.referrals = []; host.giftClaims = []; host.giftBaseline = 0; host.freeMonthsProcessed = 0; host.freeMonthsGranted = 0;
  } else {
    host.referrals = host.referrals || [];
    // backdate past the clawback window so it confirms immediately (dev only)
    host.referrals.push({ sub: 'devsub-' + Date.now() + '-' + host.referrals.length, referred: 'devbuyer', firstPaidAt: Date.now() - (CLAWBACK_MS + 60000), status: 'active' });
  }
  host.updatedAt = Date.now();
  await kvPut(env, hostKey(customerId), host);
  await processHost(env, customerId);
  const fresh = await kvGet(env, hostKey(customerId)) || host;
  return jsonResponse({ ok: true, bank: computeBank(fresh) });
}

async function mintDiscount(env, code, isDev) {
  if (isDev) return 'dev:' + code; // sandbox identity — no real Polar discount created
  const wtok = env.POLAR_WRITE_OAT;
  if (!wtok) return null;
  // NOTE: POLAR_WRITE_OAT is an organization token, so organization_id must NOT
  // be sent in the body — Polar 422s ("disallowed when using an organization
  // token"). The token already scopes to the org.
  const r = await polar(env, 'POST', '/discounts/', wtok, {
    type: 'percentage', name: `Referral ${code}`, duration: 'once',
    basis_points: REFERRAL_BASIS_POINTS, code,
    metadata: { ryli_ref: '1', code },
  });
  return (r.ok && r.data && r.data.id) ? r.data.id : null;
}
async function archiveDiscount(env, discountId) {
  try { await env.USAGE_KV.delete(discKey(discountId)); } catch { /* best effort */ }
  if (isDevId(discountId)) return; // dev discounts are fake — nothing in Polar to delete
  const wtok = env.POLAR_WRITE_OAT;
  if (!wtok) return;
  // Best-effort: delete the old discount so its code can't be reused by anyone.
  await polar(env, 'DELETE', `/discounts/${discountId}`, wtok);
}

// A host's email lives on their Polar customer record (given at checkout), not
// in our KV — fetch it so the founder knows where to send gift cards.
async function fetchCustomerEmail(env, customerId) {
  if (!customerId || String(customerId).startsWith('dev:')) return null;
  const wtok = env.POLAR_WRITE_OAT;
  if (!wtok) return null;
  const r = await polar(env, 'GET', `/customers/${customerId}`, wtok);
  return (r.ok && r.data && r.data.email) ? r.data.email : null;
}

// GET /api/rewards-admin?token=  — founder leaderboard (same 404-on-miss model)
export async function handleAdmin(request, env) {
  const url = new URL(request.url);
  const token = (url.searchParams.get('token') || '').trim();
  const expected = (env.ADMIN_TOKEN || '').trim();
  if (!expected || token !== expected) return new Response('Not found', { status: 404 });

  const hosts = [];
  let cursor;
  for (;;) {
    const page = await env.USAGE_KV.list({ prefix: 'rw:host:', cursor });
    for (const k of page.keys) {
      const h = await kvGet(env, k.name);
      if (!h) continue;
      const bank = computeBank(h);
      const claims = (h.giftClaims || []);
      const unsent = claims.filter((c) => !c.sent);
      hosts.push({
        code: h.code,
        handles: (h.handles || []).map((x) => `@${x.handle} (${x.platform})`).join(', '),
        email: null, // filled in parallel below (from Polar)
        confirmed: bank.confirmed, pending: bank.pending,
        freeMonthsEarned: bank.freeMonthsEarned, freeMonthsGranted: bank.freeMonthsGranted,
        unlockedAmount: bank.unlockedAmount, giftProgress: bank.giftProgress,
        claims: claims.map((c) => ({ amount: c.amount, store: c.store, sent: !!c.sent })),
        toSend: unsent.length,
        customerId: h.customerId,
        createdAt: h.createdAt,
        // Per-signup detail for the expandable row. Email filled from Polar below.
        signups: (h.referrals || []).map((r) => ({
          referred: r.referred || null,
          firstPaidAt: r.firstPaidAt || 0,
          refunded: r.status === 'refunded',
          email: null,
        })),
      });
    }
    if (!page.list_complete) cursor = page.cursor; else break;
  }
  // pull each host's email from Polar (where they gave it at checkout) so the
  // founder knows where to send gift cards — in parallel to keep it snappy.
  await Promise.all(hosts.map(async (h) => { h.email = await fetchCustomerEmail(env, h.customerId); }));
  // Also resolve each referred viewer's email (deduped across all hosts) so the
  // founder can see exactly who signed up under each code without leaving here.
  const referredIds = [...new Set(hosts.flatMap((h) => h.signups.map((s) => s.referred).filter(Boolean)))];
  const emailById = {};
  await Promise.all(referredIds.map(async (id) => { emailById[id] = await fetchCustomerEmail(env, id); }));
  for (const h of hosts) for (const s of h.signups) s.email = s.referred ? (emailById[s.referred] || null) : null;
  hosts.sort((a, b) => b.confirmed - a.confirmed);

  if ((url.searchParams.get('format') || '') === 'json') {
    return jsonResponse({ ok: true, hosts });
  }
  return new Response(renderAdminHtml(hosts), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

// POST /api/rewards-admin/mark-sent?token=  { customerId, idx } — toggle a gift
// claim's "sent" flag. Fulfillment tracking only; never touches the climb.
export async function handleAdminMarkSent(request, env) {
  const url = new URL(request.url);
  const token = (url.searchParams.get('token') || '').trim();
  const expected = (env.ADMIN_TOKEN || '').trim();
  if (!expected || token !== expected) return new Response('Not found', { status: 404 });
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body; try { body = await request.json(); } catch { return jsonResponse({ ok: false }, 400); }
  const customerId = String((body && body.customerId) || '');
  const idx = parseInt(body && body.idx, 10);
  const host = await kvGet(env, hostKey(customerId));
  if (!host || !Array.isArray(host.giftClaims) || !host.giftClaims[idx]) return jsonResponse({ ok: false, reason: 'not_found' }, 404);
  const c = host.giftClaims[idx];
  c.sent = !c.sent;
  c.sentAt = c.sent ? Date.now() : null;
  host.updatedAt = Date.now();
  await kvPut(env, hostKey(customerId), host);
  return jsonResponse({ ok: true, sent: c.sent });
}

// POST /api/rewards-admin/remove?token=  { code }  (or { customerId })
// Permanently purge one host and EVERY key tied to it — the host record, its
// code + discount reverse-lookups, any subscription reverse-lookups that
// credited it, and any cached license->customer entries. Built to clear out
// test/seed rows (e.g. dev-seeded codes) so the admin board shows only real
// hosts. Token-gated; never touches a different host's data. Does NOT delete
// the discount over in Polar (harmless once its KV mapping is gone — the code
// can no longer resolve to a host), so a real refund path is never affected.
export async function handleAdminRemove(request, env) {
  const url = new URL(request.url);
  const token = (url.searchParams.get('token') || '').trim();
  const expected = (env.ADMIN_TOKEN || '').trim();
  if (!expected || token !== expected) return new Response('Not found', { status: 404 });
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body; try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }

  // Resolve the target host by code (preferred) or explicit customerId.
  let customerId = String((body && body.customerId) || '').trim();
  let code = normalizeCode(body && body.code);
  if (!customerId && code) {
    const cm = await kvGet(env, codeKey(code));
    if (cm && cm.customerId) customerId = cm.customerId;
  }
  if (!customerId) return jsonResponse({ ok: false, reason: 'not_found' }, 404);

  const host = await kvGet(env, hostKey(customerId));
  const deleted = [];
  const del = async (key) => { try { await env.USAGE_KV.delete(key); deleted.push(key); } catch { /* best effort */ } };

  // Prefer the code/discount recorded on the host record itself (authoritative).
  const hostCode = (host && host.code) || code;
  const discountId = host && host.discountId;

  await del(hostKey(customerId));
  if (hostCode) await del(codeKey(hostCode));
  if (discountId) await del(discKey(discountId));

  // Sweep reverse-lookups that point back at this customer: subscription
  // credit records and cached license lookups. Both are small; a full scan is
  // fine at this scale and guarantees nothing orphaned re-credits a ghost host.
  for (const prefix of ['rw:sub:', 'rw:lic:']) {
    let cursor;
    for (;;) {
      const page = await env.USAGE_KV.list({ prefix, cursor });
      for (const k of page.keys) {
        const v = await kvGet(env, k.name);
        if (v && v.customerId === customerId) await del(k.name);
      }
      if (!page.list_complete) cursor = page.cursor; else break;
    }
  }

  return jsonResponse({ ok: true, customerId, code: hostCode || null, existed: !!host, deleted });
}

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fmtDate(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${M[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}
function renderAdminHtml(hosts) {
  // top-line totals for the stat tiles
  const tHosts = hosts.length;
  const tConfirmed = hosts.reduce((s, h) => s + (h.confirmed || 0), 0);
  const tPending = hosts.reduce((s, h) => s + (h.pending || 0), 0);
  const tFreeOwed = hosts.reduce((s, h) => s + Math.max(0, (h.freeMonthsEarned || 0) - (h.freeMonthsGranted || 0)), 0);
  const tToSend = hosts.reduce((s, h) => s + (h.toSend || 0), 0);

  const emailCell = (h) => {
    if (h.email) return `<a class="mail" href="mailto:${esc(h.email)}">${esc(h.email)}</a>`;
    if (String(h.customerId || '').startsWith('dev:')) return '<span class="muted">dev</span>';
    return '<span class="muted">—</span>';
  };
  const climbCell = (h) => {
    const pct = Math.min(100, Math.round(((h.giftProgress || 0) / 20) * 100)); // 20 signups = $200 cap
    return `<div class="climb"><div class="climb-top"><b>$${h.unlockedAmount || 0}</b><span class="muted">${h.giftProgress || 0} signups</span></div>
      <div class="bar"><i style="width:${pct}%"></i></div></div>`;
  };
  const claimsCell = (h) => {
    const list = (h.claims || []);
    if (!list.length) return '<span class="muted">—</span>';
    return list.map((c, i) => c.sent
      ? `<button class="chip chip--done" data-claim="${esc(h.customerId)}|${i}" title="Sent — click to undo">✓ $${c.amount} ${esc(c.store)}</button>`
      : `<button class="chip chip--send" data-claim="${esc(h.customerId)}|${i}" title="Click when you've emailed the card">SEND · $${c.amount} ${esc(c.store)} ✓</button>`).join(' ');
  };
  const now = Date.now();
  const statusBadge = (s) => {
    if (s.refunded) return '<span class="su-badge su-refund">Clawed back</span>';
    const clearsAt = (s.firstPaidAt || 0) + CLAWBACK_MS;
    if (now >= clearsAt) return '<span class="su-badge su-ok">Confirmed</span>';
    const days = Math.max(1, Math.ceil((clearsAt - now) / 86400000));
    return `<span class="su-badge su-wait">Clears ${esc(fmtDate(clearsAt))} · ${days} day${days === 1 ? '' : 's'}</span>`;
  };
  const detailRow = (h, i) => {
    const list = h.signups || [];
    if (!list.length) return '';
    const items = list.map((s) => `<div class="su-row">
      <span class="su-email">${s.email ? esc(s.email) : '<span class="muted">(email unavailable — look up in Polar)</span>'}</span>
      <span class="su-date">${esc(fmtDate(s.firstPaidAt))}</span>
      <span class="su-stat">${statusBadge(s)}</span>
    </div>`).join('');
    return `<tr class="sub" id="sub-${i}" hidden><td colspan="8">
      <div class="signups"><div class="su-row su-head"><span>Referred viewer</span><span>First paid</span><span>Status</span></div>${items}</div>
    </td></tr>`;
  };
  const rows = hosts.map((h, i) => {
    const hasSignups = (h.signups || []).length > 0;
    const main = `<tr class="main${h.toSend ? ' row--action' : ''}${hasSignups ? ' expandable' : ''}"${hasSignups ? ` data-row="${i}"` : ''}>
      <td class="code">${esc(h.code)}</td>
      <td class="host">${hasSignups ? '<span class="chev">▸</span>' : ''}${esc(h.handles)}</td>
      <td>${emailCell(h)}</td>
      <td class="num"><b>${h.confirmed}</b></td>
      <td class="num muted">${h.pending}</td>
      <td class="num">${h.freeMonthsGranted}/${h.freeMonthsEarned}</td>
      <td>${climbCell(h)}</td>
      <td class="claims">${claimsCell(h)}</td>
    </tr>`;
    return main + detailRow(h, i);
  }).join('');

  const tile = (label, value, cls) => `<div class="tile ${cls || ''}"><div class="t-val">${value}</div><div class="t-lbl">${label}</div></div>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex"><title>RYLI Rewards — Admin</title>
  <link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Sora:wght@600;700&family=Inter:wght@400;500;600;700&display=swap">
  <style>
  :root{--bg:#090C14;--panel:#141A28;--panel-2:#0E1320;--card:#1A2234;--edge:rgba(255,255,255,.08);--edge-2:rgba(255,255,255,.14);
    --blue:#6AAEFF;--purple:#B388FF;--cyan:#7DE7FF;--gold:#FFCF70;--good:#5BE3A6;--ink:#fff;--dim:#C7CFDB;--faint:#9AA4B4;
    --grad:linear-gradient(120deg,var(--blue),var(--purple) 54%,var(--cyan));--display:'Sora',system-ui,sans-serif;--body:'Inter',system-ui,sans-serif;color-scheme:dark}
  *{box-sizing:border-box}
  body{margin:0;font-family:var(--body);color:var(--ink);background:
    radial-gradient(900px 520px at 85% -10%,rgba(179,136,255,.14),transparent 60%),
    radial-gradient(760px 440px at 5% 0,rgba(106,174,255,.12),transparent 58%),var(--bg);min-height:100vh}
  .wrap{max-width:1560px;margin:0 auto;padding:30px 40px 64px}
  .head{display:flex;align-items:center;gap:14px;margin-bottom:6px}
  .head img{height:46px;width:auto;display:block}
  .head .meta{color:var(--faint);font-size:13px}
  .head .meta b{color:var(--dim);font-weight:600}
  .stats{display:grid;grid-template-columns:repeat(5,1fr);gap:18px;margin:22px 0 26px}
  .tile{border:1px solid var(--edge);border-radius:14px;background:linear-gradient(180deg,var(--panel),var(--panel-2));padding:14px 16px;position:relative;overflow:hidden}
  .tile::before{content:"";position:absolute;inset:0 0 auto;height:3px;background:var(--grad)}
  .t-val{font-family:var(--display);font-weight:700;font-size:26px;line-height:1;font-variant-numeric:tabular-nums}
  .t-lbl{color:var(--faint);font-size:11px;letter-spacing:.07em;text-transform:uppercase;margin-top:7px}
  .tile--send{border-color:color-mix(in srgb,var(--gold) 45%,var(--edge-2))}
  .tile--send::before{background:linear-gradient(90deg,transparent,var(--gold),transparent)}
  .tile--send .t-val{color:var(--gold)}
  .panel{border:1px solid var(--edge-2);border-radius:18px;background:linear-gradient(180deg,var(--panel),var(--panel-2));overflow:hidden}
  table{border-collapse:collapse;width:100%}
  th,td{text-align:left;padding:15px 24px;border-bottom:1px solid var(--edge);vertical-align:middle}
  thead th{color:var(--blue);font-size:11px;letter-spacing:.06em;text-transform:uppercase;background:rgba(255,255,255,.02);position:sticky;top:0}
  tbody tr:last-child td{border-bottom:0}
  tbody tr:hover td{background:rgba(255,255,255,.03)}
  .row--action td{background:rgba(255,207,112,.06)}
  .row--action:hover td{background:rgba(255,207,112,.1)}
  .num{text-align:right;font-variant-numeric:tabular-nums}
  .muted{color:var(--faint)}
  .code{font-family:var(--display);font-weight:700;color:var(--blue);letter-spacing:.04em}
  .host{color:var(--dim)}
  .mail{color:var(--cyan);text-decoration:none}.mail:hover{text-decoration:underline}
  .climb{min-width:150px}.climb-top{display:flex;align-items:baseline;gap:8px}.climb-top b{font-family:var(--display);font-size:15px}
  .bar{height:5px;border-radius:999px;background:rgba(255,255,255,.08);overflow:hidden;margin-top:6px}
  .bar>i{display:block;height:100%;border-radius:999px;background:var(--grad)}
  .claims{max-width:320px}
  .chip{display:inline-block;font-family:var(--body);font-size:11.5px;font-weight:700;border-radius:999px;padding:4px 10px;margin:2px 3px 2px 0;white-space:nowrap;cursor:pointer}
  .chip:hover{filter:brightness(1.12)}.chip:disabled{opacity:.5;cursor:default}
  .chip--send{background:rgba(255,207,112,.16);color:var(--gold);border:1px solid rgba(255,207,112,.45)}
  .chip--done{background:rgba(255,255,255,.05);color:var(--faint);border:1px solid var(--edge)}
  .empty{color:var(--faint);padding:30px;text-align:center}
  @media(max-width:860px){.stats{grid-template-columns:repeat(2,1fr)}.wrap{padding:18px 12px 40px}table{font-size:13px}}
  /* expandable per-signup detail row (additive — click a host to reveal) */
  tr.main.expandable{cursor:pointer}
  .chev{display:inline-block;color:var(--blue);margin-right:8px;font-size:11px;transition:transform .15s}
  tr.main.open .chev{transform:rotate(90deg)}
  tr.sub>td{padding:0 24px 16px;background:rgba(255,255,255,.015);border-bottom:1px solid var(--edge)}
  .signups{border:1px solid var(--edge);border-radius:12px;overflow:hidden}
  .su-row{display:grid;grid-template-columns:2fr 1fr 2fr;gap:14px;padding:11px 16px;border-bottom:1px solid var(--edge);align-items:center;font-size:13px}
  .su-row:last-child{border-bottom:0}
  .su-head{color:var(--faint);font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;background:rgba(255,255,255,.02)}
  .su-email{color:var(--cyan);word-break:break-all}
  .su-date{color:var(--dim);font-variant-numeric:tabular-nums}
  .su-badge{display:inline-block;font-size:11px;font-weight:700;border-radius:999px;padding:3px 10px;white-space:nowrap}
  .su-ok{background:rgba(91,227,166,.14);color:var(--good);border:1px solid rgba(91,227,166,.4)}
  .su-wait{background:rgba(255,207,112,.14);color:var(--gold);border:1px solid rgba(255,207,112,.4)}
  .su-refund{background:rgba(255,255,255,.05);color:var(--faint);border:1px solid var(--edge)}
  </style></head><body>
  <div class="wrap">
    <div class="head">
      <img src="/ryli-rewards-logo.png" alt="RYLI Rewards">
      <div class="meta"><b>Hosts</b> · ${tHosts} enrolled · ranked by confirmed signups</div>
    </div>
    <div class="stats">
      ${tile('Enrolled hosts', tHosts)}
      ${tile('Confirmed signups', tConfirmed)}
      ${tile('Pending', tPending)}
      ${tile('Free months owed', tFreeOwed)}
      ${tile('Cards to send', tToSend, tToSend ? 'tile--send' : '')}
    </div>
    <div class="panel">
      <table><thead><tr>
        <th>Code</th><th>Host</th><th>Email (send rewards here)</th><th class="num">Confirmed</th><th class="num">Pending</th><th>Free mo</th><th>Climb</th><th>Gift-card claims</th>
      </tr></thead><tbody>${rows || '<tr><td colspan="8" class="empty">No hosts enrolled yet.</td></tr>'}</tbody></table>
    </div>
  </div>
  <script>
    // Click a claim chip to toggle sent/not-sent. This is purely a fulfillment
    // tracker — it does NOT touch the host's climb (that already reset to $0 the
    // moment they cashed out in the app).
    var TOKEN = new URLSearchParams(location.search).get('token') || '';
    document.querySelectorAll('[data-claim]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var parts = btn.getAttribute('data-claim').split('|');
        var cust = parts.slice(0, -1).join('|'); // customerId may itself contain nothing special, but be safe
        var idx = Number(parts[parts.length - 1]);
        btn.disabled = true;
        fetch('/api/rewards-admin/mark-sent?token=' + encodeURIComponent(TOKEN), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ customerId: cust, idx: idx }),
        }).then(function (r) { return r.json(); }).then(function (r) {
          if (r && r.ok) location.reload();
          else { btn.disabled = false; alert('Could not update — try again.'); }
        }).catch(function () { btn.disabled = false; alert('Network error — try again.'); });
      });
    });
    // Click a host row to expand/collapse its per-signup detail. Clicks on the
    // email link or a claim chip are ignored here so their own actions still work.
    document.querySelectorAll('tr.main.expandable').forEach(function (row) {
      row.addEventListener('click', function (e) {
        if (e.target.closest('a,button')) return;
        var sub = document.getElementById('sub-' + row.getAttribute('data-row'));
        if (!sub) return;
        if (sub.hasAttribute('hidden')) { sub.removeAttribute('hidden'); row.classList.add('open'); }
        else { sub.setAttribute('hidden', ''); row.classList.remove('open'); }
      });
    });
  </script>
  </body></html>`;
}

// Daily cron entry — process every host so free months/milestones apply even if
// a host never reopens the page.
export async function runDaily(env) {
  let cursor;
  for (;;) {
    const page = await env.USAGE_KV.list({ prefix: 'rw:host:', cursor });
    for (const k of page.keys) {
      const cid = k.name.slice('rw:host:'.length);
      try { await processHost(env, cid); } catch (e) { console.error('rewards daily host failed:', cid, e && (e.message || String(e))); }
    }
    if (!page.list_complete) cursor = page.cursor; else break;
  }
}
