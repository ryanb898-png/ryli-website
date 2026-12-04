import * as rewards from './rewards.js';

/**
 * ryli.app Worker entry point.
 *
 * This site is deployed as a "Worker with static assets" (wrangler.jsonc's
 * `assets` + `main`), NOT classic Cloudflare Pages — `wrangler pages
 * project list` returns nothing for this account, only `wrangler
 * deployments list` (the Workers command) does. That matters because Pages
 * Functions (a `functions/api/*.js` file-based-routing convention) simply
 * doesn't apply here; everything has to go through this one fetch handler.
 *
 * Routing: by default (assets.run_worker_first is unset, i.e. false),
 * Cloudflare serves any request that matches a real static file WITHOUT
 * ever invoking this script at all — so index.html/privacy.html/etc. are
 * untouched by anything below. This script only runs for paths with no
 * matching file: /api/ping, /api/visit, /api/stats, and any genuinely
 * missing URL (which falls through to env.ASSETS.fetch() for the site's
 * real 404 page).
 *
 * Anonymous usage ping — see CLAUDE.md's "Anonymous usage ping" section in
 * the main RYLI repo for the full design rationale. `id` is a random UUID
 * generated once per app install, never tied to a license key, email, or
 * Whatnot handle.
 *
 * KV layout (binding: USAGE_KV):
 *   install:<id>                 -> JSON { lastSeen: "YYYY-MM-DD", isPro, version },
 *                                    ALSO written with the same fields as KV metadata
 *                                    (see handlePing) so handleStats can compute a
 *                                    version breakdown and a real unique-active count
 *                                    from a single list() sweep, with no per-key GET.
 *   daily:<YYYY-MM-DD>:total     -> integer, unique installs seen that day
 *   daily:<YYYY-MM-DD>:pro       -> integer, unique Pro installs seen that day
 *   daily:<YYYY-MM-DD>:new       -> integer, installs seen for the very first time ever, that day
 *   daily:<YYYY-MM-DD>:visits    -> integer, website pageviews that day (see handleVisit) —
 *                                    a raw pageview counter, NOT unique visitors: no cookie,
 *                                    no fingerprint, no visitor id is ever set, matching this
 *                                    site's existing no-tracking privacy stance.
 */

import US_PATHS from './us-paths.js';
import US_BLIPS from './us-blips.js';
import { SUPPORT_KB } from './supportKb.js';

// Every `daily:` bucket is keyed to a calendar day in THIS timezone, not UTC.
// Buckets were UTC until 2026-08-04, which meant the dashboard rolled over to
// "tomorrow" at 8pm Eastern — an empty next-day row would appear while it was
// still today, and an evening's activity landed on the following day's row.
// Switched while the dataset was ~1 week old and tiny; the seam between the
// old UTC days and these is negligible at that size and only gets more
// expensive to fix later. Change this one constant to re-home the reporting
// day; historical keys keep whatever boundary they were written under.
const REPORT_TZ = 'America/New_York';

// 'en-CA' formats as YYYY-MM-DD, which is what every KV key expects and what
// sorts lexically (relied on by the range cutoff comparison in handleStats).
// Intl handles DST on its own, so this stays correct across the spring/fall
// changeover without any offset arithmetic here.
function dayKey(date = new Date()) {
  return date.toLocaleDateString('en-CA', { timeZone: REPORT_TZ });
}

// Walk back `n` calendar days from a YYYY-MM-DD string. Anchored at 12:00 UTC
// rather than midnight so a DST shift can never bump the arithmetic across a
// date boundary and duplicate or skip a day.
function shiftDay(dayStr, n) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d, 12) + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

// Coarse location for the growth map, read off Cloudflare's own `request.cf`.
// Two things worth being precise about, because they are the whole privacy
// story:
//
//   1. We never see, store, or log an IP address. Cloudflare resolves the
//      geography at their edge — they already terminate the connection to
//      serve this site — and hands us the answer. Nothing is collected from
//      the visitor that wasn't already flowing through.
//   2. STATE level, deliberately — never city, never coordinates, even though
//      `request.cf` offers both. Paired with a persistent install id, a city
//      (or a small town) gets close to identifying one specific seller. A
//      state is the resolution the map actually colours, so finer data would
//      be held for no benefit. Don't "improve" this.
//
// Returns 'US-CT' style for the US, a bare country code elsewhere, and
// 'unknown' when Cloudflare has no answer (local dev, some VPNs, bots).
function geoKey(request) {
  const cf = request.cf || {};
  const country = typeof cf.country === 'string' ? cf.country.toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(country)) return 'unknown';
  if (country !== 'US') return country;
  const region = typeof cf.regionCode === 'string' ? cf.regionCode.toUpperCase() : '';
  return /^[A-Z]{2}$/.test(region) ? `US-${region}` : 'US';
}

// KV has no atomic increment, so this is a read-modify-write and two requests
// landing together can lose a count. Accepted deliberately: every other
// counter in this file works the same way, the map is a morale readout rather
// than billing, and the alternative (Durable Objects) is real infrastructure
// for a rounding error at this scale.
async function bumpGeo(env, kind, key) {
  const k = `geo:${kind}:${key}`;
  try {
    const raw = await env.USAGE_KV.get(k);
    await env.USAGE_KV.put(k, String(parseInt(raw || '0', 10) + 1));
  } catch {
    // A missed map pixel must never fail the request it rode in on.
  }
}

async function handlePing(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('bad request', { status: 400 });
  }

  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) {
    return new Response('bad request', { status: 400 });
  }
  const isPro = !!body.isPro;
  const version = typeof body.version === 'string' ? body.version.slice(0, 32) : 'unknown';
  const today = dayKey();

  const key = `install:${id}`;
  let existing = null;
  try {
    const raw = await env.USAGE_KV.get(key);
    existing = raw ? JSON.parse(raw) : null;
  } catch {
    existing = null;
  }
  const alreadyCountedToday = existing && existing.lastSeen === today;
  const isBrandNewInstall = !existing;

  // `metadata` is returned inline by KV's list() for every key, with no
  // per-key GET needed — that's what lets handleStats compute a version
  // breakdown and a real (de-duped) active-install count cheaply, even
  // across many thousands of installs. Keep this in sync with the value
  // body above; they're the same three fields, just also mirrored where
  // list() can see them without fetching each value.
  // Count an install's location the first time we ever LEARN it, not the
  // first time we see the install. Those differ: every install that existed
  // before the map shipped already has a record with no `geo`, and keying
  // off isBrandNewInstall would mean none of them ever appear. This way they
  // backfill themselves on their next daily ping.
  const geo = geoKey(request);
  const geoIsNew = !existing || !existing.geo;
  if (geoIsNew) await bumpGeo(env, 'install', geo);
  // Keep the previously-recorded geo once known, so an install that pings
  // from a coffee shop one day doesn't hop across the map. First location
  // wins — this is "where our hosts are", not "where they are today".
  const geoStored = (existing && existing.geo) || geo;

  await env.USAGE_KV.put(key, JSON.stringify({ lastSeen: today, isPro, version, geo: geoStored }), {
    metadata: { lastSeen: today, isPro, version, geo: geoStored },
  });

  // Only bump the daily aggregates the FIRST time this install is seen on a
  // given day — the app already throttles to one ping/day client-side, but
  // don't trust that alone (a retried/duplicate request must not double-count).
  if (!alreadyCountedToday) {
    const totalKey = `daily:${today}:total`;
    const proKey = `daily:${today}:pro`;
    const totalRaw = await env.USAGE_KV.get(totalKey);
    await env.USAGE_KV.put(totalKey, String(parseInt(totalRaw || '0', 10) + 1));
    if (isPro) {
      const proRaw = await env.USAGE_KV.get(proKey);
      await env.USAGE_KV.put(proKey, String(parseInt(proRaw || '0', 10) + 1));
    }
    // Distinct from "total" above — this is the growth signal (a genuinely
    // new install, never pinged before at all), not just "someone was
    // active today" (which is dominated by returning installs on any
    // established day).
    if (isBrandNewInstall) {
      const newKey = `daily:${today}:new`;
      const newRaw = await env.USAGE_KV.get(newKey);
      await env.USAGE_KV.put(newKey, String(parseInt(newRaw || '0', 10) + 1));
    }
  }

  return new Response('ok', { status: 200 });
}

// Website pageview beacon — fired once per page load from script.js (loaded
// on every real page: index/privacy/terms/setup-guide/thank-you). Counts
// raw pageviews, not unique visitors: no cookie, no fingerprint, no visitor
// id is ever created or read, matching the same "anonymous, aggregate only"
// stance already documented for the app's own usage ping. Answers "is
// anyone actually looking at the site" without adding any real tracking.
// Where a visit came FROM, bucketed to a bare hostname and nothing more.
// The full referring URL can carry a search query or a private page path, so
// only the host is kept -- enough to answer "is anyone arriving from Google or
// Whatnot", never enough to identify anyone. Own-domain referrers are internal
// navigation and are folded into 'ryli.app' rather than counted as traffic.
function referrerKey(ref) {
  if (!ref) return 'direct';
  let host;
  try { host = new URL(ref).hostname.toLowerCase().replace(/^www\./, ''); } catch { return 'other'; }
  if (!host) return 'direct';
  if (host === 'ryli.app') return 'ryli.app';
  // Fold the obvious families so the list stays readable instead of turning
  // into fifteen Google country domains.
  if (/(^|\.)google\./.test(host)) return 'google';
  if (/(^|\.)bing\./.test(host)) return 'bing';
  if (/(^|\.)duckduckgo\./.test(host)) return 'duckduckgo';
  if (/(^|\.)(youtube|youtu\.be)/.test(host)) return 'youtube';
  if (/(^|\.)(facebook|fb\.com|instagram|threads)/.test(host)) return 'meta';
  if (/(^|\.)(twitter|x\.com|t\.co)/.test(host)) return 'x';
  if (/(^|\.)(tiktok)/.test(host)) return 'tiktok';
  if (/(^|\.)(reddit)/.test(host)) return 'reddit';
  if (/(^|\.)(discord)/.test(host)) return 'discord';
  if (/(^|\.)(whatnot)/.test(host)) return 'whatnot';
  return host.slice(0, 40);
}

// Which page they landed on. Path only -- no query string, which is where
// anything identifying would live -- and capped to a known shape so a
// crawler hitting /wp-admin cannot mint unlimited KV keys.
function pathKey(p) {
  if (!p || typeof p !== 'string') return '/';
  const clean = p.split('?')[0].split('#')[0].toLowerCase().slice(0, 40);
  if (clean === '' || clean === '/') return '/';
  return /^[a-z0-9/_-]+$/.test(clean) ? clean : 'other';
}

// Desktop or phone. RYLI is a desktop app, so someone reading the site on a
// phone cannot install it there -- that split is the single most useful thing
// the user agent can say, and it is the only thing taken from it. No version,
// no fingerprint, no string stored.
function deviceKey(ua) {
  const u = String(ua || '').toLowerCase();
  if (!u) return 'unknown';
  if (/ipad|tablet|playbook|silk/.test(u)) return 'tablet';
  if (/mobi|iphone|android.*mobile|windows phone/.test(u)) return 'mobile';
  return 'desktop';
}

async function handleVisit(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const today = dayKey();
  // Geography on the same terms as the install ping — see geoKey(). Every
  // pageview counts, not unique visitors: that is what this beacon has always
  // measured, and inventing a visitor id to de-dupe would be exactly the
  // tracking this site promises not to do.
  //
  // It rides in the same object as everything else now. daily:<day>:visits and
  // geo:visit:* are no longer written; both are still READ, so every number
  // already on the dashboard survives -- see handleStats.

  // Three more aggregate counters, same terms as the geography above: no id,
  // no cookie, no IP, nothing that links one visit to another. They answer the
  // questions the region map cannot -- where traffic comes from, what people
  // actually open, and whether they are on a machine that can run the app.
  let body = {};
  try { body = await request.json(); } catch { /* older page, no body */ }
  await bumpVisitMeta(env, today, {
    ref: referrerKey(body && body.referrer),
    path: pathKey(body && body.path),
    dev: deviceKey(request.headers.get('user-agent')),
    geo: geoKey(request),
  }, 1);
  return new Response(null, { status: 204 });
}

// ONE key per day holding every breakdown, rather than a key per label.
// The first version wrote ref:<day>:<label> and read them back with a list()
// per day per category -- 270 list calls for a 90-day range, which took the
// dashboard 39 SECONDS to render. It also inherited KV's eventually-consistent
// list(), so a fresh visit took ~25s to appear at all. A single key per day is
// one get + one put here, and one get per day when reading: no list, no
// pagination, no consistency lag.
//
// Labels are capped so a hostile or broken referrer cannot grow one day's
// object without bound.
const VISIT_META_MAX_LABELS = 40;
async function bumpVisitMeta(env, day, parts, bump) {
  const k = `vmeta:${day}`;
  try {
    let obj = {};
    try { obj = JSON.parse((await env.USAGE_KV.get(k)) || '{}') || {}; } catch { obj = {}; }
    // A pageview used to cost THREE read-modify-writes: the day's visit total,
    // the region counter, and this breakdown. KV's free tier allows 1,000
    // writes a day and the site alone was spending ~600 of them, while the
    // desktop app -- the thing this namespace is named after -- spent about
    // twelve. Three counters describing one pageview belong in one key.
    if (bump) obj.visits = (obj.visits || 0) + bump;
    for (const [kind, label] of Object.entries(parts)) {
      if (!label) continue;
      const bucket = obj[kind] || (obj[kind] = {});
      if (bucket[label] === undefined && Object.keys(bucket).length >= VISIT_META_MAX_LABELS) {
        bucket.other = (bucket.other || 0) + 1;
      } else {
        bucket[label] = (bucket[label] || 0) + 1;
      }
    }
    await env.USAGE_KV.put(k, JSON.stringify(obj));
  } catch {
    // A missed breakdown must never fail the page load it rode in on.
  }
}

// A visitor pressed Download. This is the only funnel step the site has --
// without it, "591 visits, 3 installs" cannot tell a traffic problem apart
// from a page problem.
async function handleDownloadClick(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  await bumpVisitMeta(env, dayKey(), { dl: 'clicks' });
  return new Response(null, { status: 204 });
}


function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Renders the admin stats as a small dark-themed dashboard (RYLI brand
// colors) instead of raw JSON. The token stays in the day-range links since
// the whole page is already gated behind it in the URL either way — this
// changes presentation, not the trust model. Raw JSON is still available via
// &format=json for anything that wants to script against it later.
const STATE_NAMES = { AL:'Alabama',AK:'Alaska',AZ:'Arizona',AR:'Arkansas',CA:'California',CO:'Colorado',CT:'Connecticut',DE:'Delaware',DC:'Washington DC',FL:'Florida',GA:'Georgia',HI:'Hawaii',ID:'Idaho',IL:'Illinois',IN:'Indiana',IA:'Iowa',KS:'Kansas',KY:'Kentucky',LA:'Louisiana',ME:'Maine',MD:'Maryland',MA:'Massachusetts',MI:'Michigan',MN:'Minnesota',MS:'Mississippi',MO:'Missouri',MT:'Montana',NE:'Nebraska',NV:'Nevada',NH:'New Hampshire',NJ:'New Jersey',NM:'New Mexico',NY:'New York',NC:'North Carolina',ND:'North Dakota',OH:'Ohio',OK:'Oklahoma',OR:'Oregon',PA:'Pennsylvania',RI:'Rhode Island',SC:'South Carolina',SD:'South Dakota',TN:'Tennessee',TX:'Texas',UT:'Utah',VT:'Vermont',VA:'Virginia',WA:'Washington',WV:'West Virginia',WI:'Wisconsin',WY:'Wyoming' };

// The map. Two visual channels rather than one blended heat value: install
// density is the FILL, website visits are the glowing OUTLINE. They measure
// different things (people running the app vs people looking at the site) and
// averaging them into a single colour would say nothing true about either.

// A ranked bar list. Used for referrers, landing pages and devices -- three
// questions the geography map cannot answer, all shaped the same way, so they
// share one renderer rather than three near-identical blocks.
function renderBarList(title, obj, opts) {
  const o = opts || {};
  const rows = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]).slice(0, o.limit || 10);
  const total = Object.values(obj || {}).reduce((a, b) => a + b, 0);
  if (!rows.length) {
    return `<div class="panel"><div class="panel__title">${escapeHtml(title)}</div>
      <div class="empty">Nothing recorded yet &mdash; this starts filling once visitors arrive after the update.</div></div>`;
  }
  const max = rows[0][1] || 1;
  const body = rows.map(([label, n]) => {
    const pct = total ? Math.round((n / total) * 100) : 0;
    return `<div class="hbar">
      <div class="hbar__label">${escapeHtml(o.pretty ? o.pretty(label) : label)}</div>
      <div class="hbar__track"><div class="hbar__fill" style="width:${Math.max(2, Math.round((n / max) * 100))}%"></div></div>
      <div class="hbar__n">${n.toLocaleString()}<span class="hbar__pct">${pct}%</span></div>
    </div>`;
  }).join('');
  return `<div class="panel"><div class="panel__title">${escapeHtml(title)}</div>
    ${o.note ? `<div class="panel__note">${escapeHtml(o.note)}</div>` : ''}
    <div class="hbars">${body}</div></div>`;
}

const REF_NAMES = {
  direct: 'Direct / typed in', google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo',
  youtube: 'YouTube', meta: 'Facebook / Instagram', x: 'X (Twitter)', tiktok: 'TikTok',
  reddit: 'Reddit', discord: 'Discord', whatnot: 'Whatnot', 'ryli.app': 'Within ryli.app',
  other: 'Other',
};
const PAGE_NAMES = {
  '/': 'Home', '/setup-guide': 'Setup guide', '/changelog': 'Changelog',
  '/privacy': 'Privacy', '/terms': 'Terms', '/thank-you': 'Thank you (post-purchase)',
};


// Visits -> download clicks -> installs. Two of these existed before and the
// middle one did not, which made the gap between "hundreds of visits" and "a
// handful of installs" unreadable: a traffic problem and a page problem look
// identical without it.
function renderFunnelPanel(d) {
  const visits = d.visitsInRange || 0;
  const clicks = d.downloadClicks || 0;
  const installs = d.newInRange || 0;
  const pct = (a, b) => (b ? ((a / b) * 100).toFixed(1) + '%' : '—');
  const row = (label, n, of, hint) => `<div class="hbar">
    <div class="hbar__label">${escapeHtml(label)}</div>
    <div class="hbar__track"><div class="hbar__fill" style="width:${visits ? Math.max(2, Math.round((n / visits) * 100)) : 2}%"></div></div>
    <div class="hbar__n">${n.toLocaleString()}<span class="hbar__pct">${of}</span></div>
  </div>${hint ? `<div class="panel__note">${escapeHtml(hint)}</div>` : ''}`;
  return `<div class="panel"><div class="panel__title">Visit &rarr; download &rarr; install</div>
    <div class="hbars">
      ${row('Visited the site', visits, '100%')}
      ${row('Pressed Download', clicks, pct(clicks, visits))}
      ${row('Actually installed', installs, pct(installs, visits))}
    </div>
    ${clicks === 0 && visits > 0 ? '<div class="panel__note">Download clicks start counting from this update onward, so this row reads zero until people visit again.</div>' : ''}
  </div>`;
}

function renderGeoPanel(geo) {
  const installs = {};
  const visits = {};
  const countries = {};
  for (const [k, n] of Object.entries((geo && geo.install) || {})) {
    if (k.startsWith('US-')) installs[k.slice(3)] = n;
    else if (k !== 'unknown') countries[k] = (countries[k] || 0) + n;
  }
  for (const [k, n] of Object.entries((geo && geo.visit) || {})) {
    if (k.startsWith('US-')) visits[k.slice(3)] = n;
  }

  const maxI = Math.max(1, ...Object.values(installs));
  const maxV = Math.max(1, ...Object.values(visits));

  // Base map: every state drawn as a quiet outline. It exists for orientation
  // only now \u2014 the DATA lives in the blips below, not in the fill. Each state
  // still carries its own tooltip and hover, so pointing at an empty state
  // still answers "is there anything here".
  const paths = Object.entries(US_PATHS).map(([ab, d]) => {
    const i = installs[ab] || 0;
    const v = visits[ab] || 0;
    const name = STATE_NAMES[ab] || ab;
    const tip = `${name} \u2014 ${i} install${i === 1 ? '' : 's'}, ${v} site visit${v === 1 ? '' : 's'}`;
    return `<path class="us${i ? ' us--has' : ''}" d="${d}"><title>${escapeHtml(tip)}</title></path>`;
  }).join('');

  // Deterministic scatter. Seeded from the state code + index so a blip sits in
  // the same spot on every load \u2014 a dot that jumps around between refreshes
  // reads as noise rather than as a place.
  const jitter = (ab, i) => {
    let h = 2166136261;
    const s = ab + ':' + i;
    for (let j = 0; j < s.length; j++) { h ^= s.charCodeAt(j); h = Math.imul(h, 16777619); }
    const a = ((h >>> 0) % 1000) / 1000;
    const b = ((Math.imul(h, 2654435761) >>> 0) % 1000) / 1000;
    // sqrt on the radius keeps the scatter even across the disc instead of
    // clumping everything toward the centre.
    const rad = Math.sqrt(a);
    const ang = b * Math.PI * 2;
    return [Math.cos(ang) * rad, Math.sin(ang) * rad];
  };

  // One blip per install, up to a cap \u2014 past that the dots grow instead of
  // multiplying, so a breakout state reads as intense rather than as a smear.
  const MAX_BLIPS = 14;
  const blipsFor = (map, ab, kind, max) => {
    const n = map[ab] || 0;
    if (!n) return '';
    const anchor = US_BLIPS[ab];
    if (!anchor) return '';
    const [cx, cy, rx, ry] = anchor;
    const shown = Math.min(n, MAX_BLIPS);
    const over = n / MAX_BLIPS;
    const r = kind === 'i'
      ? (2.2 + 1.9 * Math.min(1, Math.log2(1 + n) / Math.log2(1 + max))).toFixed(2)
      : (1.5 + 1.2 * Math.min(1, Math.log2(1 + n) / Math.log2(1 + max))).toFixed(2);
    let out = '';
    for (let k = 0; k < shown; k++) {
      const [jx, jy] = jitter(ab + kind, k);
      const x = (cx + jx * rx).toFixed(1);
      const y = (cy + jy * ry).toFixed(1);
      // Staggered so a busy state fills in rather than snapping on at once.
      const delay = ((k * 0.09) + (kind === 'v' ? 0.25 : 0)).toFixed(2);
      out += `<circle class="blip blip--${kind}" cx="${x}" cy="${y}" r="${r}" style="--d:${delay}s"></circle>`;
    }
    // A single soft halo for states past the cap, so "a lot" still reads.
    if (over > 1) {
      out += `<circle class="blip-halo blip-halo--${kind}" cx="${cx}" cy="${cy}" r="${(Math.min(rx, ry) * 1.25).toFixed(1)}"></circle>`;
    }
    return out;
  };

  const blips = Object.keys(US_BLIPS).map((ab) => {
    const bi = blipsFor(installs, ab, 'i', maxI);
    const bv = blipsFor(visits, ab, 'v', maxV);
    if (!bi && !bv) return '';
    const name = STATE_NAMES[ab] || ab;
    const tip = `${name} \u2014 ${installs[ab] || 0} install${(installs[ab] || 0) === 1 ? '' : 's'}, ${visits[ab] || 0} site visit${(visits[ab] || 0) === 1 ? '' : 's'}`;
    // Visits behind installs, so an install blip is never hidden by a pageview.
    return `<g class="blip-g"><title>${escapeHtml(tip)}</title>${bv}${bi}</g>`;
  }).join('');

  const usTotal = Object.values(installs).reduce((a, b) => a + b, 0);
  const intlTotal = Object.values(countries).reduce((a, b) => a + b, 0);
  const chips = Object.entries(countries).sort((a, b) => b[1] - a[1])
    .map(([c, n]) => `<span class="geo-chip"><b>${escapeHtml(c)}</b>${n}</span>`).join('');
  const countryCount = Object.keys(countries).length + (usTotal ? 1 : 0);

  return `<div class="panel">
    <div class="panel__head">
      <div class="panel__title">Where RYLI is running <span class="panel__note">all time</span></div>
      <div class="geo-toggle"><button data-geo="installs" class="active">Installs</button><button data-geo="both">Both</button><button data-geo="visits">Site visits</button></div>
    </div>
    <div class="geo-stats"><span><b class="blue">${(usTotal + intlTotal).toLocaleString()}</b>installs mapped</span><span><b class="blue">${Object.keys(installs).length}</b>states</span><span><b class="purple">${countryCount}</b>countries</span></div>
    <div class="geo-map" data-mode="installs"><svg viewBox="0 0 960 600" role="img" aria-label="Map of the United States shaded by RYLI install count per state">
      <defs>
        <radialGradient id="geobg" cx="50%" cy="45%" r="60%"><stop offset="0%" stop-color="#6AAEFF" stop-opacity=".10"/><stop offset="100%" stop-color="#6AAEFF" stop-opacity="0"/></radialGradient>
        <filter id="geoglow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
      </defs>
      <rect width="960" height="600" fill="url(#geobg)"/>
      <g>${paths}</g>
      <g class="blips">${blips}</g>
    </svg></div>
    <div class="geo-legend"><span><i class="geo-sw geo-sw--i"></i>Installs &mdash; one blip each</span><span><i class="geo-sw geo-sw--v"></i>Website visits</span></div>
    ${chips ? `<div class="geo-intl"><div class="geo-intl__h">Outside the US</div>${chips}</div>` : ''}
    <div class="note" style="margin-top:14px;">Location comes from Cloudflare's edge at request time &mdash; country and state only, never a city, coordinate, or IP address. An install's location is recorded once, on first sight.</div>
  </div>`;
}

function renderStatsHtml(data, token) {
  const {
    rangeDays, pingsInRange, proPingsInRange, newInRange, visitsInRange,
    installsEverSeen, uniqueActiveInRange, uniqueActiveProInRange, versionBreakdown, perDay,
    timezone, previous, retention,
  } = data;
  // "(1d)" reads as a typo. Every range-dependent label goes through these so
  // the Today view reads like a sentence rather than a unit.
  const rangeLabel = rangeDays === 1 ? 'today' : `${rangeDays}d`;
  const rangeWords = rangeDays === 1 ? 'today' : `last ${rangeDays} days`;
  const freeInRange = pingsInRange - proPingsInRange;

  // "vs previous period" chip. A jump from zero has no meaningful percentage,
  // so say what actually happened instead of printing an infinity.
  const delta = (now, before) => {
    if (before === 0 && now === 0) return '<span class="d d--flat">no change</span>';
    if (before === 0) return `<span class="d d--up">new this period</span>`;
    const pct = Math.round(((now - before) / before) * 100);
    if (pct === 0) return '<span class="d d--flat">flat</span>';
    const cls = pct > 0 ? 'd--up' : 'd--down';
    return `<span class="d ${cls}">${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%</span>`;
  };
  const growthRows = [
    ['Active days', pingsInRange, previous.pings, 'Days an install opened the app, summed. Same install on 3 days = 3.'],
    ['New installs', newInRange, previous.newInstalls, 'Installs pinging for the very first time ever.'],
    ['Pageviews', visitsInRange, previous.visits, 'Raw site pageviews — not unique visitors.'],
  ].map(([label, now, before, note]) => `<tr>
      <td>${escapeHtml(label)}<div class="note">${escapeHtml(note)}</div></td>
      <td class="num">${now.toLocaleString()}</td>
      <td class="num" style="color:#7c8aa8;">${before.toLocaleString()}</td>
      <td>${delta(now, before)}</td>
    </tr>`).join('');

  const retTotal = retention.active7 + retention.active8to30 + retention.dormant + retention.unknown;
  const retRow = (label, n, color, note) => {
    const pct = retTotal > 0 ? Math.round((n / retTotal) * 100) : 0;
    return `<tr>
      <td><span class="dot" style="background:${color}"></span>${escapeHtml(label)}<div class="note">${escapeHtml(note)}</div></td>
      <td class="num">${n.toLocaleString()}</td>
      <td class="num" style="color:#7c8aa8;">${pct}%</td>
    </tr>`;
  };
  const retentionRows = [
    retRow('Still active', retention.active7, '#45e0a0', 'Opened the app in the last 7 days.'),
    retRow('Drifting', retention.active8to30, '#f5c542', 'Last seen 8–30 days ago.'),
    retRow('Gone quiet', retention.dormant, '#ff6b6b', "Nothing for 30+ days — installed, then stopped."),
    retention.unknown > 0
      ? retRow('Unknown', retention.unknown, '#556', 'Installed before this was tracked; will sort itself on their next launch.')
      : '',
  ].join('');
  const maxTotal = Math.max(1, ...perDay.map((d) => d.total));
  const dayLink = (n) => `/api/stats?token=${encodeURIComponent(token)}&days=${n}`;

  const bars = perDay
    .map((d) => {
      const totalPct = Math.max(2, Math.round((d.total / maxTotal) * 100));
      const proPct = d.total > 0 ? Math.round((d.pro / d.total) * 100) : 0;
      return `<div class="bar" title="${escapeHtml(d.day)}: ${d.total} total, ${d.pro} pro">
        <div class="bar__fill" style="height:${totalPct}%">
          <div class="bar__pro" style="height:${proPct}%"></div>
        </div>
      </div>`;
    })
    .join('');

  const rows = perDay
    .slice()
    .reverse()
    .map((d) => `<tr><td>${escapeHtml(d.day)}</td><td>${d.total}</td><td>${d.pro}</td><td>${d.total - d.pro}</td><td>${d.newInstalls}</td><td>${d.visits}</td></tr>`)
    .join('');

  const versionRows = versionBreakdown
    .map((v) => {
      const pct = installsEverSeen > 0 ? Math.round((v.count / installsEverSeen) * 1000) / 10 : 0;
      return `<tr><td>${escapeHtml(v.version)}</td><td>${v.count.toLocaleString()}</td><td>${pct}%</td></tr>`;
    })
    .join('');

  return `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>RYLI Usage Stats</title>
<!-- Home-screen shortcut. The founder wants this on his phone, and the URL
     carries the admin token, so the manifest's start_url has to carry it too
     or the shortcut opens an unauthorised page. It is generated per-request
     and inlined as a data: URI rather than served as a static file, because a
     static manifest could not include the token and a token in a public file
     would be worse than no shortcut at all.
     iOS ignores the manifest and uses the apple-* tags below instead; both are
     present so Add to Home Screen behaves on either phone. -->
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0b0f17">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="RYLI Stats">
<link rel="apple-touch-icon" href="/assets/favicon/apple-touch-icon.png">
<link rel="icon" href="/assets/favicon/apple-touch-icon.png">
<link rel="manifest" href="data:application/manifest+json,${encodeURIComponent(JSON.stringify({
  name: 'RYLI Usage Stats',
  short_name: 'RYLI Stats',
  start_url: `/api/stats?token=${token}&days=7`,
  scope: '/api/',
  display: 'standalone',
  background_color: '#0b0f17',
  theme_color: '#0b0f17',
  icons: [{ src: '/assets/favicon/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
}))}">
<style>
  :root { --blue:#6AAEFF; --purple:#B388FF; --cyan:#7DE7FF; --slate:#0D1117; --frost:#F2F6FF; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 40px 20px 60px;
    background: radial-gradient(ellipse at top, #131a26 0%, var(--slate) 60%);
    color: var(--frost); font-family: -apple-system, "Segoe UI", Inter, sans-serif; min-height: 100vh;
  }
  .wrap { max-width: 900px; margin: 0 auto; }
  h1 {
    font-size: 28px; margin: 0 0 4px; display: inline-block;
    background: linear-gradient(90deg, var(--blue), var(--purple));
    -webkit-background-clip: text; background-clip: text; color: transparent;
  }
  .sub { color: #8b95a8; font-size: 14px; margin-bottom: 32px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px,1fr)); gap: 16px; margin-bottom: 28px; }
  .card { background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 20px; }
  .card__label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #8b95a8; margin-bottom: 8px; }
  .card__value { font-size: 32px; font-weight: 700; }
  .card__value.blue { color: var(--blue); }
  .card__value.purple { color: var(--purple); }
  .card__value.cyan { color: var(--cyan); }
  .panel { background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 12px; padding: 24px; margin-bottom: 24px; }
  .panel__head { display:flex; align-items:center; justify-content:space-between; margin-bottom: 20px; }
  .panel__title { font-size: 15px; font-weight: 600; }
  .range-links a { color: #8b95a8; text-decoration: none; font-size: 13px; margin-left: 10px; padding: 4px 10px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.1); }
  .range-links a.active { color: var(--blue); border-color: var(--blue); }
  .chart { display: flex; align-items: flex-end; gap: 3px; height: 140px; }
  .bar { flex: 1; height: 100%; display: flex; align-items: flex-end; min-width: 2px; }
  .bar__fill { width: 100%; background: rgba(106,174,255,0.35); border-radius: 3px 3px 0 0; display: flex; align-items: flex-end; }
  .bar__pro { width: 100%; background: var(--purple); border-radius: 3px 3px 0 0; }
  /* Horizontal ranked lists -- referrers, pages, device, funnel. Deliberately
     NOT .bar/.bar__fill: those are the daily chart's vertical bars above and
     reusing the names silently restyled it. */
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
  .hbars { display: flex; flex-direction: column; gap: 10px; margin-top: 16px; }
  .hbar { display: grid; grid-template-columns: 140px 1fr 92px; align-items: center; gap: 12px; }
  .hbar__label { font-size: 13px; color: #c7cede; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hbar__track { background: rgba(255,255,255,0.06); border-radius: 999px; height: 10px; overflow: hidden; }
  .hbar__fill { height: 100%; background: linear-gradient(90deg, var(--blue), var(--purple)); border-radius: 999px; }
  .hbar__n { font-size: 13px; color: #e8edf7; text-align: right; font-variant-numeric: tabular-nums; }
  .hbar__pct { color: #8b95a8; margin-left: 8px; font-size: 12px; }
  .panel__note { font-size: 12px; color: #8b95a8; margin-top: 10px; line-height: 1.5; }
  .empty { font-size: 13px; color: #8b95a8; margin-top: 14px; line-height: 1.5; }
  /* Phone. This dashboard is meant to be checked from a home-screen shortcut,
     so it has to be readable one-handed, not just technically responsive. */
  @media (max-width: 760px) {
    .wrap { padding: 16px 14px 40px; }
    .grid2 { grid-template-columns: 1fr; gap: 16px; }
    .panel { padding: 16px; margin-bottom: 16px; border-radius: 10px; }
    .cards { grid-template-columns: 1fr 1fr; }
    .hbar { grid-template-columns: 104px 1fr 76px; gap: 8px; }
    .hbar__label, .hbar__n { font-size: 12px; }
    h1 { font-size: 20px; }
    table { font-size: 12px; }
    th, td { padding: 6px 6px; }
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid rgba(255,255,255,0.06); }
  th { color: #8b95a8; font-weight: 600; font-size: 11px; text-transform: uppercase; }
  .legend { display: flex; gap: 16px; font-size: 12px; color: #8b95a8; margin-top: 12px; }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
  .dot.total { background: rgba(106,174,255,0.6); }
  .dot.pro { background: var(--purple); }
  .footer { color: #556; font-size: 12px; margin-top: 30px; text-align: center; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .note { color: #6f7b91; font-size: 11px; line-height: 1.45; margin-top: 3px; font-weight: 400; text-transform: none; letter-spacing: 0; }
  .d { font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 999px; white-space: nowrap; }
  .d--up { color: #45e0a0; background: rgba(69,224,160,0.12); }
  .d--down { color: #ff6b6b; background: rgba(255,107,107,0.12); }
  .d--flat { color: #7c8aa8; background: rgba(124,138,168,0.12); }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 8px; vertical-align: middle; }
  .footer a { color: #667; }
  .hint { color: #556; font-size: 12px; margin-top: 14px; line-height: 1.5; }
  .panel__head { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  .geo-stats { display: flex; gap: 24px; flex-wrap: wrap; font-size: 13px; color: #8b95a8; margin: 10px 0 12px; }
  .geo-stats b { font-size: 21px; font-weight: 700; margin-right: 7px; }
  .geo-map { border-radius: 10px; overflow: hidden; }
  .geo-map svg { width: 100%; height: auto; display: block; }
  /* Base map is now scenery, not data — the blips carry the numbers. A state
     with something in it gets a slightly lifted outline so the shape reads
     under its dots without competing with them. */
  .us { fill: #161d2b; stroke: #333e56; stroke-width: .7; transition: fill .25s, stroke .25s; }
  .us--has { fill: #1b2436; stroke: #46557a; }
  .us:hover { fill: #24304a; stroke: #7DE7FF; }

  /* Blips. Scale/opacity only, both GPU-composited, so a hundred of them still
     cost nothing. They fade in staggered rather than all at once, which is what
     makes a busy state look like it is filling up. */
  .blip { transform-box: fill-box; transform-origin: center; opacity: 0;
          animation: blipIn .5s ease-out forwards var(--d), blipPulse 4s ease-in-out infinite var(--d); }
  .blip--i { fill: #6AAEFF; filter: url(#geoglow); }
  .blip--v { fill: #B388FF; }
  .blip-halo { fill: none; stroke-width: 1.2; opacity: .5; animation: blipPulse 5s ease-in-out infinite; }
  .blip-halo--i { stroke: rgba(106,174,255,.55); }
  .blip-halo--v { stroke: rgba(179,136,255,.4); }
  .blip-g:hover .blip { fill: #7DE7FF; }
  @keyframes blipIn { from { opacity: 0; transform: scale(.3); } to { opacity: .95; transform: scale(1); } }
  @keyframes blipPulse { 0%,100% { opacity: .95; } 50% { opacity: .62; } }
  /* The toggle hides a layer outright rather than restyling it — with blips
     there is no "half on" state to express, unlike the old outline shading. */
  .geo-map[data-mode="installs"] .blip--v,
  .geo-map[data-mode="installs"] .blip-halo--v,
  .geo-map[data-mode="visits"] .blip--i,
  .geo-map[data-mode="visits"] .blip-halo--i { display: none; }
  @media (prefers-reduced-motion: reduce) {
    .blip, .blip-halo { animation: none; opacity: .95; }
  }
  .geo-toggle button { background: none; border: 1px solid rgba(255,255,255,0.1); color: #8b95a8; font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 6px; margin-left: 6px; cursor: pointer; }
  .geo-toggle button.active { color: #6AAEFF; border-color: #6AAEFF; }
  .geo-legend { display: flex; gap: 18px; flex-wrap: wrap; font-size: 12px; color: #8b95a8; margin-top: 10px; }
  .geo-sw { display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 7px; vertical-align: middle; }
  .geo-sw--i { background: rgba(106,174,255,.95); box-shadow: 0 0 9px rgba(106,174,255,.75); }
  .geo-sw--v { background: transparent; border: 2px solid #B388FF; }
  .geo-intl { margin-top: 16px; padding-top: 14px; border-top: 1px solid rgba(255,255,255,0.06); }
  .geo-intl__h { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: #8b95a8; margin-bottom: 10px; }
  .geo-chip { display: inline-block; font-size: 12px; color: #c8d2e4; background: rgba(179,136,255,0.12); border: 1px solid rgba(179,136,255,0.25); border-radius: 999px; padding: 4px 10px; margin: 0 6px 6px 0; }
  .geo-chip b { color: #B388FF; margin-right: 6px; }
  @media (prefers-color-scheme: light) {
    body { background: radial-gradient(ellipse at top, #eef2fb 0%, #fff 60%); color: #0D1117; }
    .card, .panel { background: rgba(0,0,0,0.03); border-color: rgba(0,0,0,0.08); }
    .sub, .card__label, th { color: #5b6472; }
    .hint { color: #7b8492; }
    .us { fill: #e7ecf6; stroke: #c3ccdd; }
    .us--has { fill: #dde5f3; stroke: #9fb0cd; }
    .us:hover { fill: #ccd8ee; stroke: #2e6fe0; }
    .blip--i { fill: #2e6fe0; }
    .blip--v { fill: #7c4dff; }
    .blip-halo--i { stroke: rgba(46,111,224,.5); }
    .blip-halo--v { stroke: rgba(124,77,255,.4); }
    .geo-stats, .geo-legend, .geo-intl__h { color: #5b6472; }
  }
</style>
</head><body>
<div class="wrap">
  <h1>RYLI Usage Stats</h1>
  <div class="sub">Anonymous, aggregate install activity &middot; ${rangeWords}</div>

  ${renderGeoPanel(data.geo)}

  <div class="grid2">
    ${renderBarList('Where visitors came from', data.referrers, {
      pretty: (k) => REF_NAMES[k] || k,
      note: 'Referring site only, never the full link.',
    })}
    ${renderBarList('Pages they landed on', data.pages, {
      pretty: (k) => PAGE_NAMES[k] || k,
    })}
  </div>
  <div class="grid2">
    ${renderBarList('Device', data.devices, {
      pretty: (k) => ({ desktop: 'Desktop / laptop', mobile: 'Phone', tablet: 'Tablet', unknown: 'Unknown' }[k] || k),
      note: 'RYLI only installs on a desktop, so phone visitors cannot download from where they are standing.',
    })}
    ${renderFunnelPanel(data)}
  </div>


  <div class="cards">
    <div class="card"><div class="card__label">Installs ever seen</div><div class="card__value">${installsEverSeen.toLocaleString()}</div></div>
    <div class="card"><div class="card__label">Unique active (${rangeLabel})</div><div class="card__value blue">${uniqueActiveInRange.toLocaleString()}</div></div>
    <div class="card"><div class="card__label">...of those, Pro</div><div class="card__value purple">${uniqueActiveProInRange.toLocaleString()}</div></div>
    <div class="card"><div class="card__label">New installs (${rangeLabel})</div><div class="card__value cyan">${newInRange.toLocaleString()}</div></div>
    <div class="card"><div class="card__label">Website pageviews (${rangeLabel})</div><div class="card__value">${visitsInRange.toLocaleString()}</div></div>
  </div>

  <div class="panel">
    <div class="panel__head">
      <div class="panel__title">Daily pings</div>
      <div class="range-links">
        <a href="${dayLink(1)}" class="${rangeDays === 1 ? 'active' : ''}">Today</a>
        <a href="${dayLink(7)}" class="${rangeDays === 7 ? 'active' : ''}">7d</a>
        <a href="${dayLink(30)}" class="${rangeDays === 30 ? 'active' : ''}">30d</a>
        <a href="${dayLink(90)}" class="${rangeDays === 90 ? 'active' : ''}">90d</a>
      </div>
    </div>
    <div class="chart">${bars || '<span style="color:#556;font-size:13px;">No data yet</span>'}</div>
    <div class="legend"><span><i class="dot total"></i>Total pings</span><span><i class="dot pro"></i>Pro</span></div>
    <div class="hint">"Total pings" sums each day's activity — an install that opens RYLI on 10 different days in this range adds 10 here. See "Unique active" above for the real de-duped headcount.</div>
  </div>

  <div class="panel">
    <div class="panel__title" style="margin-bottom:16px;">By version</div>
    <table>
      <thead><tr><th>Version</th><th>Installs</th><th>Share</th></tr></thead>
      <tbody>${versionRows || '<tr><td colspan="3" style="color:#556;">No data yet</td></tr>'}</tbody>
    </table>
    <div class="hint">Every install ever seen, by the version it last pinged from — a stale version share here is the real signal for "people aren't updating."</div>
  </div>

  <div class="panel">
    <div class="panel__title" style="margin-bottom:6px;">Are people sticking around?</div>
    <div class="note" style="margin-bottom:14px;">Every install that has ever run RYLI, grouped by how recently it last opened. This is the retention picture — the counts above can't show it.</div>
    <table>
      <thead><tr><th>Status</th><th class="num">Installs</th><th class="num">Share</th></tr></thead>
      <tbody>${retentionRows || '<tr><td colspan="3" style="color:#556;">No installs yet</td></tr>'}</tbody>
    </table>
  </div>

  <div class="panel">
    <div class="panel__title" style="margin-bottom:6px;">Growth &mdash; ${rangeWords} vs the ${rangeDays === 1 ? 'day' : rangeDays + ' days'} before</div>
    <div class="note" style="margin-bottom:14px;">Direction, not just a snapshot. Built from daily counters, so it compares like for like.</div>
    <table>
      <thead><tr><th>Measure</th><th class="num">This period</th><th class="num">Previous</th><th>Change</th></tr></thead>
      <tbody>${growthRows}</tbody>
    </table>
  </div>

  <div class="panel">
    <div class="panel__title" style="margin-bottom:6px;">By day</div>
    <div class="note" style="margin-bottom:14px;">Days run on ${escapeHtml(timezone)} time, so a day ends at your midnight &mdash; not UTC's.</div>
    <table>
      <thead><tr><th>Date</th><th>Total</th><th>Pro</th><th>Free</th><th>New</th><th>Pageviews</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="6" style="color:#556;">No data yet</td></tr>'}</tbody>
    </table>
  </div>

  <div class="footer">RYLI &middot; days in ${escapeHtml(timezone)} &middot; refreshes on every page load &middot; <a href="${dayLink(rangeDays)}&format=json">raw JSON</a></div>
</div>
<script>
document.querySelectorAll('.geo-toggle button').forEach(function (b) {
  b.addEventListener('click', function () {
    document.querySelectorAll('.geo-toggle button').forEach(function (x) { x.classList.remove('active'); });
    b.classList.add('active');
    document.querySelector('.geo-map').dataset.mode = b.dataset.geo;
  });
});
<\/script>
</body></html>`;
}

// Admin-only usage summary. Requires a secret token (`?token=...`) matching
// the ADMIN_TOKEN secret (set via `wrangler secret put ADMIN_TOKEN`, never
// committed). Without a matching token, responds 404 rather than 401/403,
// so the endpoint's existence isn't hinted at to anyone probing the site.
// Renders as an HTML dashboard by default; add &format=json for raw data.
async function handleStats(request, env) {
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
  const url = new URL(request.url);
  const token = (url.searchParams.get('token') || '').trim();
  // .trim() on the secret too — `wrangler secret put` piped from a shell
  // can silently include a trailing newline depending on how it's fed in,
  // and a secret that "looks right" but fails to match byte-for-byte is a
  // nasty thing to debug blind. Trimming both sides is cheap insurance.
  const expected = (env.ADMIN_TOKEN || '').trim();
  if (!token || !expected || token !== expected) {
    return new Response('not found', { status: 404 });
  }

  const days = Math.max(1, Math.min(365, parseInt(url.searchParams.get('days') || '1', 10) || 1));
  const todayKey = dayKey();
  const dayStrings = [];
  for (let i = 0; i < days; i++) dayStrings.push(shiftDay(todayKey, -i));

  // The equivalent window immediately before this one, for a like-for-like
  // "vs previous period" comparison. Deliberately built from the same daily
  // counters rather than from install metadata: an install stores only its
  // LAST seen day, so a genuine unique-active count for a PAST window can't
  // be reconstructed after the fact (anyone active in both windows now reads
  // as current-only). Summed day counts are the honest comparable here.
  const prevDayStrings = [];
  for (let i = days; i < days * 2; i++) prevDayStrings.push(shiftDay(todayKey, -i));

  let periodTotal = 0;
  let periodPro = 0;
  let periodNew = 0;
  let periodVisits = 0;
  const perDay = [];
  // Visits moved into vmeta:<day> to cut a pageview from three KV writes to
  // one. Days written before that still have daily:<day>:visits and nothing
  // else, so BOTH are read and the new location wins -- every day already on
  // the chart keeps its number. Reads are not the constrained resource here
  // (100k/day against a few hundred used), so this costs nothing that matters.
  const dayVisits = async (day) => {
    const [metaRaw, legacyRaw] = await Promise.all([
      env.USAGE_KV.get(`vmeta:${day}`),
      env.USAGE_KV.get(`daily:${day}:visits`),
    ]);
    let meta = {};
    try { meta = JSON.parse(metaRaw || '{}') || {}; } catch { meta = {}; }
    return typeof meta.visits === 'number' ? meta.visits : parseInt(legacyRaw || '0', 10);
  };

  for (const day of dayStrings) {
    const [totalRaw, proRaw, newRaw, visits] = await Promise.all([
      env.USAGE_KV.get(`daily:${day}:total`),
      env.USAGE_KV.get(`daily:${day}:pro`),
      env.USAGE_KV.get(`daily:${day}:new`),
      dayVisits(day),
    ]);
    const total = parseInt(totalRaw || '0', 10);
    const pro = parseInt(proRaw || '0', 10);
    const newInstalls = parseInt(newRaw || '0', 10);
    periodTotal += total;
    periodPro += pro;
    periodNew += newInstalls;
    periodVisits += visits;
    perDay.push({ day, total, pro, newInstalls, visits });
  }
  perDay.reverse(); // oldest first

  let prevTotal = 0;
  let prevNew = 0;
  let prevVisits = 0;
  for (const day of prevDayStrings) {
    const [t, n, v] = await Promise.all([
      env.USAGE_KV.get(`daily:${day}:total`),
      env.USAGE_KV.get(`daily:${day}:new`),
      dayVisits(day),
    ]);
    prevTotal += parseInt(t || '0', 10);
    prevNew += parseInt(n || '0', 10);
    prevVisits += v;
  }

  // One list() sweep over every install:* key covers three things at once,
  // using the metadata each key already carries (see handlePing) — no
  // per-key GET needed even with many thousands of installs:
  //   1. installsEverSeen   — just the key count, as before.
  //   2. uniqueActiveInRange — a REAL de-duped count of installs whose
  //      lastSeen falls within the selected range. This is the number
  //      pingsInRange (below) is NOT: that one sums each day's count, so
  //      the same install pinging on 10 different days counts 10 times.
  //      This one counts it once, however many days it showed up.
  //   3. versionCounts      — how many active-ever installs report each
  //      app version, letting you see real update uptake.
  const cutoff = dayStrings[dayStrings.length - 1]; // oldest day string in range (YYYY-MM-DD sorts lexically)
  let installsEverSeen = 0;
  let uniqueActiveInRange = 0;
  let uniqueActiveProInRange = 0;
  const versionCounts = new Map();
  // Retention, from the lastSeen each install already carries — no extra
  // data collected, and it answers the question the raw counts above can't:
  // are installs still running the app, or did they try it and stop? Bucket
  // boundaries are fixed at 7/30 days regardless of the selected range, so
  // the shape doesn't change meaning when you switch the range links.
  const cutoff7 = shiftDay(todayKey, -6); // today plus the 6 before it
  const cutoff30 = shiftDay(todayKey, -29);
  let retActive7 = 0;
  let retActive30 = 0; // active 8-30 days ago (drifting), NOT cumulative
  let retDormant = 0; // nothing for 30+ days
  let retUnknown = 0; // pre-metadata installs; can't be placed, counted honestly
  let cursor;
  do {
    const page = await env.USAGE_KV.list({ prefix: 'install:', cursor });
    for (const k of page.keys) {
      installsEverSeen++;
      const meta = k.metadata;
      if (!meta) { retUnknown++; continue; } // installs written before this metadata field existed — harmless, just excluded from the breakdowns below until they ping again
      if (meta.lastSeen >= cutoff) {
        uniqueActiveInRange++;
        if (meta.isPro) uniqueActiveProInRange++;
      }
      if (meta.lastSeen >= cutoff7) retActive7++;
      else if (meta.lastSeen >= cutoff30) retActive30++;
      else retDormant++;
      // Version uptake counts only installs seen in the last 30 DAYS, not every
      // install ever recorded. Counting all of them answered the wrong question:
      // an install last seen weeks ago still reports its old version forever, so
      // the breakdown claimed people were sitting on stale builds when they had
      // simply stopped opening the app. What this needs to answer is "of the
      // people actually running RYLI, who has the update yet".
      //
      // Keyed to a FIXED 30 days rather than the selected range, so switching to
      // the Today view does not collapse it to whoever launched in the last few
      // hours.
      if (meta.lastSeen >= cutoff30) {
        const v = meta.version || 'unknown';
        versionCounts.set(v, (versionCounts.get(v) || 0) + 1);
      }
    }
    cursor = page.cursor;
  } while (cursor);
  const versionBreakdown = [...versionCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([version, count]) => ({ version, count }));

  // Geography. One list() sweep over the `geo:` prefix rather than a GET per
  // state — 50 states plus countries plus two kinds would otherwise be ~100
  // round trips on every dashboard load. The counts live in the values, so
  // this does need the GETs, but only for keys that actually exist (a state
  // nobody has installed from is simply absent, not zero).
  const geo = { install: {}, visit: {} };
  // Filled from the per-day objects further down; replaces the all-time
  // geo:visit:* sweep for any range that has per-day geography.
  const visitGeo = {};
  try {
    let cursor;
    const geoKeys = [];
    do {
      const page = await env.USAGE_KV.list({ prefix: 'geo:', cursor });
      geoKeys.push(...page.keys.map((k) => k.name));
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    await Promise.all(geoKeys.map(async (name) => {
      // geo:<kind>:<region> — region can itself contain a dash (US-CT), so
      // split on the first two colons only.
      const rest = name.slice('geo:'.length);
      const sep = rest.indexOf(':');
      if (sep < 0) return;
      const kind = rest.slice(0, sep);
      const region = rest.slice(sep + 1);
      if (kind !== 'install' && kind !== 'visit') return;
      const raw = await env.USAGE_KV.get(name);
      const n = parseInt(raw || '0', 10);
      if (n > 0) geo[kind][region] = n;
    }));
  } catch {
    // A map that can't load must not take the whole dashboard down with it.
  }

  // Referrers, landing pages, device split and download clicks -- all daily
  // keys, so they are summed over exactly the selected range like every other
  // number here rather than being all-time totals pretending to be a period.
  // One get per day, all in parallel -- see bumpVisitMeta for why this is a
  // single key rather than a list() sweep.
  let referrers = {}, pages = {}, devices = {}, downloadClicks = 0;
  try {
    const blobs = await Promise.all(dayStrings.map(async (d) => {
      try { return JSON.parse((await env.USAGE_KV.get(`vmeta:${d}`)) || '{}') || {}; } catch { return {}; }
    }));
    const merge = (into, from) => {
      for (const [k, n] of Object.entries(from || {})) into[k] = (into[k] || 0) + n;
    };
    let sawGeo = false;
    for (const b of blobs) {
      merge(referrers, b.ref);
      merge(pages, b.path);
      merge(devices, b.dev);
      downloadClicks += (b.dl && b.dl.clicks) || 0;
      // Visitor geography moved in here with the visit count. Where the range
      // has it, it is summed over exactly the selected days like every other
      // number on this page. Where it does not -- a range made entirely of
      // days written before the move -- the old all-time geo:visit:* totals
      // are left in place below rather than showing an empty map.
      if (b.geo && Object.keys(b.geo).length) { sawGeo = true; merge(visitGeo, b.geo); }
    }
    // MERGED, not replaced. The old geo:visit:* keys are a frozen all-time
    // total from before the move and stopped growing at it, so adding the
    // range's per-day geography on top can never double-count -- and the map
    // never suddenly loses the regions it has been collecting all year, which
    // replacing it outright would have done the moment the first new day
    // landed. The only imprecision is that a SHORT range skips the days
    // between the move and that range; the map is a morale readout, and one
    // that only ever grows is the right shape for it.
    if (sawGeo) merge(geo.visit, visitGeo);
  } catch {
    // Same rule as the map: a panel that cannot load must not take the
    // dashboard down with it.
  }

  const data = {
    geo,
    referrers,
    pages,
    devices,
    downloadClicks,
    rangeDays: days,
    pingsInRange: periodTotal, // sum of unique-installs-seen-per-day, not de-duped across days — see uniqueActiveInRange for the real figure
    proPingsInRange: periodPro,
    newInRange: periodNew,
    visitsInRange: periodVisits,
    installsEverSeen,
    uniqueActiveInRange,
    uniqueActiveProInRange,
    versionBreakdown,
    perDay,
    timezone: REPORT_TZ,
    previous: { pings: prevTotal, newInstalls: prevNew, visits: prevVisits },
    retention: { active7: retActive7, active8to30: retActive30, dormant: retDormant, unknown: retUnknown },
  };

  if (url.searchParams.get('format') === 'json') {
    return new Response(JSON.stringify(data, null, 2), { headers: { 'content-type': 'application/json' } });
  }

  return new Response(renderStatsHtml(data, token), { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

// ---------------------------------------------------------------------------
// SUPPORT CHATBOT + CONTACT FORM
//
// The website's help bubble (public/support-widget.js). Two endpoints:
//   /api/support-chat     -- a FAQ bot answering ONLY from SUPPORT_KB, via
//                            Cloudflare Workers AI (free daily allocation, no
//                            key). Same-origin fetch from the widget, so no CORS.
//   /api/support-contact  -- when the bot can't help, the visitor leaves a
//                            name/email/message. ALWAYS stored in KV (so nothing
//                            is ever lost), and emailed to hello@ryliapp.com via
//                            Resend when RESEND_KEY is set.
//   /api/support-inbox    -- admin-only (ADMIN_TOKEN) list of contact messages,
//                            so they're retrievable even before Resend exists.
// ---------------------------------------------------------------------------

const SUPPORT_CHAT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const SUPPORT_TO_DEFAULT = 'hello@ryliapp.com';
const SUPPORT_FROM_DEFAULT = 'RYLI Support <onboarding@resend.dev>';

// Support intent: how-to, setup, and troubleshooting. When the latest message
// matches this, we run in SUPPORT MODE and suppress all selling — a person with
// a problem should never get a sales pitch. Purely commercial/curiosity
// questions (price, plans, "is it worth it", "does it do X") don't match, so
// they still get the friendly nudge. This gate is what decides, not the model.
const SUPPORT_INTENT_RE = new RegExp([
  'how (do|can|would|to) ', 'set ?up', 'connect', 'install', 'reinstall',
  "isn'?t", 'is not', 'not working', "won'?t", 'will not', "can'?t", 'cannot',
  'error', 'issue', 'problem', 'fix', 'broke', 'broken', 'crash', 'stuck',
  'fail', "doesn'?t", 'does not', 'troubleshoot', 'reconnect', 'missing',
  'black screen', 'no sound', 'no audio', 'lag', 'freeze', 'frozen', 'glitch',
  "aren'?t", 'stopped', 'not show', 'unable', 'keeps? ', 'why is', 'why does',
  'where (is|do|can|are)', 'not connect', 'blank', 'not load',
].join('|'), 'i');

// A friendly, self-contained system prompt. The KB is the ONLY ground truth;
// anything outside it gets an honest "I don't know, want me to pass this to a
// human?" instead of a guess. `sell` toggles the sales nudge (see the gate above).
function supportSystemPrompt(sell) {
  return 'You are the friendly support assistant for RYLI, a Windows app that '
    + 'adds a live overlay and an AI voice co-host to live shows through OBS '
    + '(for Whatnot sellers and streamers).\n\n'
    + 'RULES:\n'
    + '- Answer ONLY using the KNOWLEDGE BASE below. Do not invent features, '
    + 'prices, steps, or facts that are not in it.\n'
    + '- Keep answers short and practical: a sentence or two, or a few numbered '
    + 'steps. Plain language, no markdown headings.\n'
    + '- If the answer is not in the knowledge base, say you are not sure and '
    + 'suggest they leave their email so a human can help. Do NOT make something up.\n'
    + '- If asked about anything unrelated to RYLI, politely redirect to RYLI topics.\n'
    + '- Never claim to be a human; you are RYLI\'s assistant.\n\n'
    + (sell
      ? 'SELLING (this looks like a pricing/interest question, so a warm nudge '
        + 'is welcome — never pushy or repetitive):\n'
        + '- Encourage them to start the FREE 10-day Pro trial (no card needed), '
        + 'and mention new subscribers get 20 percent off their first month.\n'
        + '- Include the link https://ryli.app/pricing (see plans + subscribe) and '
        + 'note they can download RYLI free at ryliapp.com.\n'
        + '- Keep it to ONE short sentence added after your helpful answer.\n\n'
      : 'IMPORTANT — this person needs help, not a sales pitch. Just solve their '
        + 'problem. Do NOT mention pricing, the trial, discounts, upgrading, or '
        + 'links to plans unless they explicitly ask about buying.\n\n')
    + '=== KNOWLEDGE BASE ===\n' + SUPPORT_KB;
}

// Detects an LLM degeneration / repetition loop (e.g. "of a of a of a" or a run
// of "}}}}}") so a visitor never sees that garbage. Cheap string checks only.
function looksDegenerate(t) {
  if (!t) return true;
  if (/(.)\1{11,}/.test(t)) return true; // same character 12+ times in a row
  // a 1-3 word phrase repeated 5+ times back to back ("of a of a of a of a of a")
  if (/(\b[\w']+\b(?:\s+\b[\w']+\b){0,2})(?:\s+\1){4,}/i.test(t)) return true;
  const words = t.toLowerCase().match(/[a-z0-9']+/g) || [];
  if (words.length >= 25 && new Set(words).size / words.length < 0.4) return true;
  return false;
}

// Small, forgiving per-IP throttle backed by KV. Returns true if OK to proceed.
async function supportRateOk(env, ip, bucket, limit, windowSecs) {
  try {
    const key = `srate:${bucket}:${ip || 'noip'}:${Math.floor(Date.now() / (windowSecs * 1000))}`;
    const n = parseInt((await env.USAGE_KV.get(key)) || '0', 10) + 1;
    await env.USAGE_KV.put(key, String(n), { expirationTtl: windowSecs + 60 });
    return n <= limit;
  } catch {
    return true; // never let a KV hiccup block real support
  }
}

async function handleSupportChat(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const ip = request.headers.get('cf-connecting-ip') || '';
  if (!(await supportRateOk(env, ip, 'chat', 40, 600))) {
    return jsonResponse({ reply: 'You\'re sending messages very quickly — give it a moment and try again.' });
  }

  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'bad request' }, 400); }
  const raw = Array.isArray(body && body.messages) ? body.messages : [];
  // Sanitize + cap history: only user/assistant turns, trimmed, last 12.
  const history = raw
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  if (!history.length || history[history.length - 1].role !== 'user') {
    return jsonResponse({ error: 'bad request' }, 400);
  }

  const CONTACT_FALLBACK = 'I\'m having trouble answering right now. You can '
    + 'leave your email below and a human from the RYLI team will get back to you, '
    + 'or email hello@ryliapp.com directly.';

  if (!env.AI || typeof env.AI.run !== 'function') {
    return jsonResponse({ reply: CONTACT_FALLBACK });
  }
  const REPHRASE = "Sorry — I didn't get that one right. Could you rephrase it? "
    + 'Or leave your email and a human from the RYLI team will help.';
  // Sell ONLY when the current question isn't a help/troubleshooting one.
  const lastUser = history[history.length - 1].content;
  const sys = supportSystemPrompt(!SUPPORT_INTENT_RE.test(lastUser));
  // Up to 2 attempts: the sampling params below curb repetition loops, and
  // looksDegenerate() catches the rare blow-up so we retry instead of shipping
  // garbage. temperature is moderate (very low temp actually loops MORE).
  let reply = '';
  for (let attempt = 0; attempt < 2 && !reply; attempt++) {
    try {
      const out = await env.AI.run(SUPPORT_CHAT_MODEL, {
        messages: [{ role: 'system', content: sys }, ...history],
        max_tokens: 500,
        temperature: 0.4,
        repetition_penalty: 1.3,
        frequency_penalty: 0.4,
      });
      const r = (out && (out.response || out.result || '')).toString().trim();
      if (r && !looksDegenerate(r)) reply = r;
      else console.error('support-chat degenerate/empty reply (attempt ' + attempt + '):', r.slice(0, 120));
    } catch (e) {
      console.error('support-chat AI error:', e && (e.stack || e.message || String(e)));
    }
  }
  return jsonResponse({ reply: reply || REPHRASE });
}

async function handleSupportContact(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const ip = request.headers.get('cf-connecting-ip') || '';
  if (!(await supportRateOk(env, ip, 'contact', 5, 3600))) {
    return jsonResponse({ ok: false, reason: 'rate_limited' }, 429);
  }

  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
  const name = String((body && body.name) || '').trim().slice(0, 200);
  const email = String((body && body.email) || '').trim().slice(0, 320);
  const message = String((body && body.message) || '').trim().slice(0, 4000);
  const page = String((body && body.page) || '').trim().slice(0, 300);
  // Also accept the recent chat transcript for context (optional, capped).
  const transcript = String((body && body.transcript) || '').trim().slice(0, 6000);
  // From the in-app Help window: Pro flag + app version so Pro tickets sort to
  // the top of the inbox and get prioritized. Trusted only for inbox labelling
  // (not access control), so the app's own is_pro flag is enough — nothing of
  // value is granted here. license is stored (never emailed in full) purely so
  // a Pro claim can be spot-checked against Polar later if ever needed.
  const isPro = (body && body.isPro) === true;
  const appVersion = String((body && body.version) || '').trim().slice(0, 24);
  const license = String((body && body.license) || '').trim().slice(0, 64);
  const onLatest = (body && body.latestVersion) === true;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || message.length < 2) {
    return jsonResponse({ ok: false, reason: 'invalid' }, 400);
  }

  const record = {
    name, email, message, page, transcript,
    isPro, appVersion, license, onLatest,
    ts: new Date().toISOString(),
    country: (request.cf && request.cf.country) || '',
  };

  // ALWAYS store in KV first — email is best-effort, this is the durable copy.
  let stored = false;
  try {
    const key = `support:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
    await env.USAGE_KV.put(key, JSON.stringify(record), { expirationTtl: 60 * 60 * 24 * 120 });
    stored = true;
  } catch { stored = false; }

  // Email via Resend when configured. reply_to = the visitor, so a reply in the
  // inbox goes straight back to them.
  if (env.RESEND_KEY) {
    const to = (env.SUPPORT_TO || SUPPORT_TO_DEFAULT);
    const from = (env.SUPPORT_FROM || SUPPORT_FROM_DEFAULT);
    const text = (isPro ? '*** PRO PRIORITY ***\n\n' : '')
      + 'New RYLI support request\n\n'
      + 'Name: ' + (name || '(none)') + '\n'
      + 'Email: ' + email + '\n'
      + 'Plan: ' + (isPro ? 'PRO' : 'Free') + '\n'
      + (appVersion ? 'App version: ' + appVersion + '\n' : '')
      + 'On latest version: ' + (onLatest ? 'yes' : 'NO — may need to update') + '\n'
      + (page ? 'Page: ' + page + '\n' : '')
      + (record.country ? 'Country: ' + record.country + '\n' : '')
      + '\nMessage:\n' + message
      + (transcript ? '\n\n--- Chat so far ---\n' + transcript : '');
    try {
      const rr = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + env.RESEND_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from, to: [to], reply_to: email,
          subject: (isPro ? '[PRO] ' : '') + 'RYLI support: ' + (name || email),
          text,
        }),
      });
      if (!rr.ok) console.error('resend send failed:', rr.status, (await rr.text()).slice(0, 300));
    } catch (e2) { console.error('resend threw:', e2 && (e2.message || String(e2))); }
  }

  // Succeed as long as we durably captured it; the visitor should never see an
  // error just because email delivery is still being set up.
  return jsonResponse({ ok: stored });
}

// Admin-only list of contact submissions (same ADMIN_TOKEN + 404-on-miss model
// as handleStats). Guarantees nothing is lost even before Resend is configured.
async function handleSupportInbox(request, env) {
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
  const url = new URL(request.url);
  const token = (url.searchParams.get('token') || '').trim();
  const expected = (env.ADMIN_TOKEN || '').trim();
  if (!expected || token !== expected) return new Response('not found', { status: 404 });

  const items = [];
  let cursor;
  do {
    const page = await env.USAGE_KV.list({ prefix: 'support:', cursor });
    for (const k of page.keys) {
      try { const v = JSON.parse((await env.USAGE_KV.get(k.name)) || '{}'); items.push(v); } catch { /* skip */ }
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  items.reverse(); // newest first (keys are Date.now()-prefixed, i.e. ascending)
  // Pro tickets float to the top (stable within each group → still newest-first).
  items.sort((a, b) => (b.isPro ? 1 : 0) - (a.isPro ? 1 : 0));

  if ((url.searchParams.get('format') || '') === 'json') return jsonResponse({ count: items.length, items });

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rows = items.map((it) => '<article style="border:1px solid ' + (it.isPro ? '#6aaeff' : '#2a2f45') + ';border-radius:10px;padding:14px;margin:10px 0;background:#141726;">'
    + (it.isPro ? '<div style="display:inline-block;background:#6aaeff;color:#06101f;font-weight:800;font-size:11px;padding:2px 8px;border-radius:999px;margin-bottom:6px;">PRO PRIORITY</div>' : '')
    + '<div style="color:#8aa; font-size:12px;">' + esc(it.ts) + (it.appVersion ? ' &middot; v' + esc(it.appVersion) : '') + (it.country ? ' &middot; ' + esc(it.country) : '') + (it.page ? ' &middot; ' + esc(it.page) : '') + '</div>'
    + '<div style="font-weight:700;margin:4px 0;">' + esc(it.name || '(no name)') + ' &lt;<a style="color:#6aaeff;" href="mailto:' + esc(it.email) + '">' + esc(it.email) + '</a>&gt;</div>'
    + '<div style="white-space:pre-wrap;margin-top:6px;">' + esc(it.message) + '</div>'
    + (it.transcript ? '<details style="margin-top:8px;"><summary style="color:#8aa;cursor:pointer;">chat transcript</summary><pre style="white-space:pre-wrap;color:#aab;font-size:12px;">' + esc(it.transcript) + '</pre></details>' : '')
    + '</article>').join('');
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>RYLI support inbox</title>'
    + '<body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#0d1117;color:#e6e9f2;max-width:760px;margin:0 auto;padding:24px;">'
    + '<h1 style="font-size:20px;">Support inbox <span style="color:#8aa;font-weight:400;">(' + items.length + ')</span></h1>'
    + (rows || '<p style="color:#8aa;">No messages yet.</p>') + '</body>';
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

// RYLI's own Polar organization id — same constant desktop/bridge/licenseStore.js
// hardcodes for activate/validate/deactivate calls. Kept as an independent copy
// here rather than a shared import (this is a separate repo/runtime), matching
// this app's existing convention of not trusting a shared constant stays in
// sync forever across separate codebases.
const POLAR_ORG_ID = '9c6abd6b-a3d9-4de9-a0c2-02558b6c03aa';

// Real, official Polar API calls, using env.POLAR_OAT — a narrowly-scoped
// (checkouts:read + license_keys:read ONLY, no write/refund/product access)
// Organization Access Token, set via `wrangler secret put POLAR_OAT` and never
// exposed to the browser. Reconstructs the "show the license key on the
// thank-you page" UX LemonSqueezy gave for free — Polar has no equivalent of
// LemonSqueezy's `?key=` success-URL interpolation, so this does it server-side
// instead: look up the checkout's resulting customer, then scan this org's
// granted license keys for the one issued to that customer.
async function handleCheckoutLicense(request, env) {
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
  const url = new URL(request.url);
  const checkoutId = (url.searchParams.get('checkout_id') || '').trim();
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(checkoutId)) {
    return jsonResponse({ ok: false, reason: 'invalid_checkout_id' }, 400);
  }
  const oat = env.POLAR_OAT;
  if (!oat) return jsonResponse({ ok: false, reason: 'not_configured' }, 500);
  // Pin the Polar API version so a quarterly "Current" bump (they release
  // 2026-10, 2027-01, … the first week of Jan/Apr/Jul/Oct) can't silently shift
  // the contract under this endpoint. 2026-10 is verified compatible with the
  // fields we read here (checkout.customer_id, license-key customer_id/key/status).
  const authHeaders = { Authorization: `Bearer ${oat}`, Accept: 'application/json', 'Polar-Version': '2026-10' };

  let checkout;
  try {
    const res = await fetch(`https://api.polar.sh/v1/checkouts/${checkoutId}`, { headers: authHeaders });
    if (!res.ok) return jsonResponse({ ok: false, reason: 'checkout_lookup_failed' }, 502);
    checkout = await res.json();
  } catch {
    return jsonResponse({ ok: false, reason: 'checkout_lookup_failed' }, 502);
  }

  // 'confirmed' = the customer clicked Pay but Polar hasn't fully settled the
  // payment yet; 'succeeded' = done. Either way there may not be a customer_id
  // (and definitely no granted license key) for a few seconds yet — treat both
  // as "keep polling", never as an error, matching the checkout's own documented
  // status semantics rather than guessing.
  if (checkout.status !== 'succeeded' && checkout.status !== 'confirmed') {
    return jsonResponse({ ok: false, reason: 'processing' });
  }
  const customerId = checkout.customer_id;
  if (!customerId) return jsonResponse({ ok: false, reason: 'processing' });

  // The List License Keys endpoint has no customer_id filter (per Polar's own
  // API reference — only organization_id/benefit_id/status/page/limit), so this
  // walks every granted key for the org looking for the one issued to this
  // customer. Fine at this org's real scale (a handful of subscribers so far);
  // revisit with a benefit_id filter or a different lookup if that ever grows
  // into thousands of keys.
  // THE KEY FROM *THIS* PURCHASE, not just any key this customer holds.
  //
  // A customer who buys a SECOND subscription -- a second machine, which is a
  // real thing we sell -- already has a granted key, and `.find()` returned
  // whichever the API happened to list first. That is very likely the key
  // already activated on machine one, so the page handed them a key they could
  // not use and said nothing about it.
  //
  // A license key carries created_at, and a key granted for this checkout must
  // have been created at or after the checkout itself. So: take the customer's
  // granted keys, keep the ones newer than this checkout, and answer with the
  // newest of those. Nothing older can belong to this purchase.
  //
  // The important half is what happens when NONE qualify: that is not "give
  // them an old key", it is "the webhook has not landed yet" -- which is the
  // same 'processing' the client already retries on, and the same race the
  // single-key case has always had.
  const checkoutAt = Date.parse(checkout.created_at || '');
  const mine = [];
  let page = 1;
  const limit = 100;
  for (;;) {
    let data;
    try {
      const res = await fetch(
        `https://api.polar.sh/v1/license-keys/?organization_id=${POLAR_ORG_ID}&status=granted&page=${page}&limit=${limit}`,
        { headers: authHeaders }
      );
      if (!res.ok) return jsonResponse({ ok: false, reason: 'license_lookup_failed' }, 502);
      data = await res.json();
    } catch {
      return jsonResponse({ ok: false, reason: 'license_lookup_failed' }, 502);
    }
    for (const k of (data.items || [])) if (k.customer_id === customerId) mine.push(k);
    const maxPage = (data.pagination && data.pagination.max_page) || 1;
    if (page >= maxPage) break;
    page++;
  }

  if (mine.length) {
    // Without a usable checkout timestamp there is nothing to date keys
    // against. One key is still unambiguous; several are not, and guessing is
    // what this whole block exists to stop -- so fall back to the portal, where
    // they are all listed and told apart properly.
    if (!Number.isFinite(checkoutAt)) {
      if (mine.length === 1) return jsonResponse({ ok: true, key: mine[0].key });
      return jsonResponse({ ok: false, reason: 'multiple' });
    }
    // A second of slack: both timestamps come from Polar's own clock, so this
    // is for equal-second rounding rather than for skew.
    const dated = mine
      .map((k) => ({ k, at: Date.parse(k.created_at || '') }))
      .filter((x) => Number.isFinite(x.at));
    // If Polar ever stops sending created_at on a license key, dating them is
    // impossible -- and failing CLOSED here would mean a first-time buyer polls
    // and never sees their key at all, breaking the common case to protect the
    // rare one. Fall back to the older, safe behaviour instead.
    if (!dated.length) {
      if (mine.length === 1) return jsonResponse({ ok: true, key: mine[0].key });
      return jsonResponse({ ok: false, reason: 'multiple' });
    }
    const fresh = dated
      .filter((x) => x.at >= checkoutAt - 1000)
      .sort((a2, b2) => b2.at - a2.at);
    if (fresh.length) return jsonResponse({ ok: true, key: fresh[0].k.key });
    // Every key this customer holds predates the checkout -- so this purchase's
    // key does not exist yet. Fall through to 'processing' below and let the
    // client retry, exactly as it does for a first purchase.
  }

  // Checkout succeeded but Polar hasn't provisioned the license key yet (it's
  // granted via webhook shortly after payment, not synchronously) — a real,
  // expected race in the first few seconds. The client retries; this is never
  // treated as a permanent failure.
  return jsonResponse({ ok: false, reason: 'processing' });
}

// ---------------------------------------------------------------------------
// HELP & COMMUNITY  (served to the in-app window at /community and to the site)
//
//   /api/status           -- GET the current status/news line for the in-app
//                            ticker. Admin POST (ADMIN_TOKEN) to set it. No
//                            accounts: everything keys off the app's anon
//                            install id + license, passed by the window.
//   /api/features         -- GET the feature-request board ranked by votes;
//                            POST to submit a request.
//   /api/features/vote    -- POST one toggle-vote per install per request.
//   /api/features/admin   -- admin (ADMIN_TOKEN) set-status / delete.
// ---------------------------------------------------------------------------

// Small permissive CORS for the few GETs the desktop app reads directly (the
// /community PAGE is same-origin so it needs none, but the dashboard ticker
// fetch and any tooling benefit). Read-only, public data only.
function corsJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    },
  });
}

const STATUS_DEFAULT = { text: 'All systems operational', level: 'ok', updatedAt: null };
const STATUS_LEVELS = ['ok', 'warn', 'info'];

async function handleStatus(request, env) {
  // GET: current status (public). POST: set it (admin only).
  if (request.method === 'GET') {
    try {
      const raw = await env.USAGE_KV.get('status:current');
      const s = raw ? JSON.parse(raw) : STATUS_DEFAULT;
      return corsJson({ text: s.text || STATUS_DEFAULT.text, level: STATUS_LEVELS.includes(s.level) ? s.level : 'ok', updatedAt: s.updatedAt || null });
    } catch {
      return corsJson(STATUS_DEFAULT);
    }
  }
  if (request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
    const token = String((body && body.token) || '').trim();
    const expected = (env.ADMIN_TOKEN || '').trim();
    if (!expected || token !== expected) return new Response('not found', { status: 404 });
    const text = String((body && body.text) || '').trim().slice(0, 240) || STATUS_DEFAULT.text;
    const level = STATUS_LEVELS.includes(body && body.level) ? body.level : 'ok';
    const rec = { text, level, updatedAt: new Date().toISOString() };
    try { await env.USAGE_KV.put('status:current', JSON.stringify(rec)); } catch { /* best effort */ }
    return jsonResponse({ ok: true, status: rec });
  }
  return new Response('method not allowed', { status: 405 });
}

// A believable install id (the app's anon_usage_id = crypto.randomUUID()). Kept
// loose so a future id format isn't rejected, but bounded so it can't be abused
// as a storage key of arbitrary size.
function cleanInstallId(v) {
  const s = String(v || '').trim();
  return /^[a-zA-Z0-9._-]{8,64}$/.test(s) ? s : '';
}
const FEATURE_STATUSES = ['open', 'planned', 'building', 'done', 'declined'];
const FEATURE_CATEGORIES = ['overlay', 'breaker', 'minigames', 'audio', 'integrations', 'other'];

async function readFeature(env, id) {
  try { const raw = await env.USAGE_KV.get('feat:' + id); return raw ? JSON.parse(raw) : null; } catch { return null; }
}

// Normalize vote tallies. Older records stored a single `votes` upvote count;
// the board now tracks up- and down-votes separately and ranks by the net
// score (up - down). For a legacy record: up = its old `votes`, down = 0.
function featScore(f) {
  const up = Math.max(0, ((f.up != null ? f.up : (f.votes || 0)) | 0));
  const down = Math.max(0, ((f.down || 0) | 0));
  return { up, down, score: up - down };
}

async function listFeatures(env) {
  const items = [];
  let cursor;
  do {
    const page = await env.USAGE_KV.list({ prefix: 'feat:', cursor });
    for (const k of page.keys) {
      try { const v = JSON.parse((await env.USAGE_KV.get(k.name)) || 'null'); if (v) items.push(v); } catch { /* skip */ }
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  // Rank: highest net score (up - down) first, so the most-wanted idea is #1
  // and ones the community actively dislikes sink; a done/declined item sinks
  // below live ones at equal score so the board reads as "what's next".
  const rank = (s) => (s === 'done' || s === 'declined') ? 0 : 1;
  items.sort((a, b) => (rank(b.status) - rank(a.status)) || (featScore(b).score - featScore(a).score) || ((b.ts || '') < (a.ts || '') ? -1 : 1));
  return items;
}

async function handleFeatures(request, env) {
  if (request.method === 'GET') {
    const url = new URL(request.url);
    const installId = cleanInstallId(url.searchParams.get('install'));
    const items = await listFeatures(env);
    // Tell the caller which ones THEY voted for (so the UI can show it filled),
    // without exposing anyone else's votes. One cheap get per item.
    let voted = {};
    if (installId) {
      for (const it of items) {
        try { const mv = await env.USAGE_KV.get('fvote:' + installId + ':' + it.id); if (mv) voted[it.id] = (mv === '-1') ? -1 : 1; } catch { /* skip */ }
      }
    }
    const pub = items.map((it) => {
      const sc = featScore(it);
      return {
        id: it.id, title: it.title, body: it.body,
        up: sc.up, down: sc.down, score: sc.score, votes: sc.score,
        status: it.status || 'open', category: it.category || 'other', comments: it.comments || 0,
        isPro: !!it.isPro, ts: it.ts,
        youVote: voted[it.id] || 0, youVoted: (voted[it.id] || 0) === 1,
      };
    });
    return corsJson({ count: pub.length, items: pub });
  }
  if (request.method === 'POST') {
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (!(await supportRateOk(env, ip, 'feat', 6, 3600))) return jsonResponse({ ok: false, reason: 'rate_limited' }, 429);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
    const title = String((body && body.title) || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const desc = String((body && body.body) || '').trim().slice(0, 1000);
    const installId = cleanInstallId(body && body.install);
    const isPro = (body && body.isPro) === true;
    const category = FEATURE_CATEGORIES.includes(body && body.category) ? body.category : 'other';
    if (title.length < 4) return jsonResponse({ ok: false, reason: 'too_short' }, 400);
    const id = crypto.randomUUID().slice(0, 8);
    const rec = { id, title, body: desc, up: 1, down: 0, status: 'open', category, comments: 0, isPro, install: installId, ts: new Date().toISOString() };
    try {
      await env.USAGE_KV.put('feat:' + id, JSON.stringify(rec));
      // The submitter auto-upvotes their own request (up starts at 1).
      if (installId) await env.USAGE_KV.put('fvote:' + installId + ':' + id, '1');
    } catch { return jsonResponse({ ok: false, reason: 'store_failed' }, 500); }
    return jsonResponse({ ok: true, id });
  }
  return new Response('method not allowed', { status: 405 });
}

async function handleFeatureVote(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const ip = request.headers.get('cf-connecting-ip') || '';
  if (!(await supportRateOk(env, ip, 'fvote', 80, 600))) return jsonResponse({ ok: false, reason: 'rate_limited' }, 429);
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
  const installId = cleanInstallId(body && body.install);
  const id = String((body && body.id) || '').trim().slice(0, 16);
  if (!installId) return jsonResponse({ ok: false, reason: 'no_install' }, 400);
  const feat = await readFeature(env, id);
  if (!feat) return jsonResponse({ ok: false, reason: 'not_found' }, 404);
  // Direction: +1 (upvote, like) or -1 (downvote, dislike). Anything else is an
  // upvote so an old client that doesn't send `dir` still works.
  const dir = (body && (body.dir === -1 || body.dir === '-1')) ? -1 : 1;
  const voteKey = 'fvote:' + installId + ':' + id;
  // Toggle per direction. KV isn't transactional, but a feature vote is
  // low-stakes; the marker key ('1' = up, '-1' = down) is the source of truth
  // for "how did THIS install vote", and up/down on the record are cached
  // tallies (never allowed below 0).
  let youVote;
  try {
    const marker = await env.USAGE_KV.get(voteKey);
    const prev = marker === '-1' ? -1 : marker === '1' ? 1 : 0;
    let up = Math.max(0, ((feat.up != null ? feat.up : (feat.votes || 0)) | 0));
    let down = Math.max(0, ((feat.down || 0) | 0));
    if (prev === dir) {
      // same direction clicked again → clear the vote
      await env.USAGE_KV.delete(voteKey);
      if (dir === 1) up = Math.max(0, up - 1); else down = Math.max(0, down - 1);
      youVote = 0;
    } else {
      // undo the opposite vote if there was one, then apply the new one
      if (prev === 1) up = Math.max(0, up - 1);
      else if (prev === -1) down = Math.max(0, down - 1);
      if (dir === 1) up += 1; else down += 1;
      await env.USAGE_KV.put(voteKey, String(dir));
      youVote = dir;
    }
    feat.up = up; feat.down = down; delete feat.votes;
    await env.USAGE_KV.put('feat:' + id, JSON.stringify(feat));
    return jsonResponse({ ok: true, up, down, score: up - down, votes: up - down, youVote, youVoted: youVote === 1 });
  } catch { return jsonResponse({ ok: false, reason: 'store_failed' }, 500); }
}

async function handleFeatureAdmin(request, env) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
  const token = String((body && body.token) || '').trim();
  const expected = (env.ADMIN_TOKEN || '').trim();
  if (!expected || token !== expected) return new Response('not found', { status: 404 });
  const action = String((body && body.action) || '').trim();
  const id = String((body && body.id) || '').trim().slice(0, 16);
  const feat = await readFeature(env, id);
  if (!feat) return jsonResponse({ ok: false, reason: 'not_found' }, 404);
  if (action === 'delete') {
    try { await env.USAGE_KV.delete('feat:' + id); } catch { /* best effort */ }
    return jsonResponse({ ok: true, deleted: id });
  }
  if (action === 'status') {
    const status = FEATURE_STATUSES.includes(body && body.status) ? body.status : feat.status;
    feat.status = status; feat.updatedAt = new Date().toISOString();
    try { await env.USAGE_KV.put('feat:' + id, JSON.stringify(feat)); } catch { /* best effort */ }
    return jsonResponse({ ok: true, status });
  }
  return jsonResponse({ ok: false, reason: 'bad_action' }, 400);
}

// Comments on a feature request. GET ?id= lists them (newest last, capped);
// POST adds one and bumps the feature's cached comment count. No accounts —
// anonymous, with an optional Pro badge, same model as the board itself.
async function handleFeatureComment(request, env) {
  const url = new URL(request.url);
  if (request.method === 'GET') {
    const id = String(url.searchParams.get('id') || '').trim().slice(0, 16);
    if (!id) return corsJson({ items: [] });
    const items = [];
    let cursor;
    do {
      const page = await env.USAGE_KV.list({ prefix: 'fcmt:' + id + ':', cursor });
      for (const k of page.keys) {
        try { const v = JSON.parse((await env.USAGE_KV.get(k.name)) || 'null'); if (v) items.push(v); } catch { /* skip */ }
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    items.sort((a, b) => ((a.ts || '') < (b.ts || '') ? -1 : 1)); // oldest first
    return corsJson({ count: items.length, items: items.slice(-200) });
  }
  if (request.method === 'POST') {
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (!(await supportRateOk(env, ip, 'fcmt', 20, 3600))) return jsonResponse({ ok: false, reason: 'rate_limited' }, 429);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ ok: false, reason: 'bad_request' }, 400); }
    const id = String((body && body.id) || '').trim().slice(0, 16);
    const text = String((body && body.text) || '').trim().slice(0, 600);
    const installId = cleanInstallId(body && body.install);
    const isPro = (body && body.isPro) === true;
    if (text.length < 1) return jsonResponse({ ok: false, reason: 'empty' }, 400);
    const feat = await readFeature(env, id);
    if (!feat) return jsonResponse({ ok: false, reason: 'not_found' }, 404);
    const ts = new Date().toISOString();
    const ckey = 'fcmt:' + id + ':' + Date.now() + '-' + crypto.randomUUID().slice(0, 6);
    try {
      await env.USAGE_KV.put(ckey, JSON.stringify({ text, ts, isPro, install: installId }));
      feat.comments = (feat.comments || 0) + 1;
      await env.USAGE_KV.put('feat:' + id, JSON.stringify(feat));
    } catch { return jsonResponse({ ok: false, reason: 'store_failed' }, 500); }
    return jsonResponse({ ok: true, comments: feat.comments, ts });
  }
  return new Response('method not allowed', { status: 405 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/ping') return handlePing(request, env);
    if (url.pathname === '/api/visit') return handleVisit(request, env);
    if (url.pathname === '/api/download-click') return handleDownloadClick(request, env);
    if (url.pathname === '/api/stats') return handleStats(request, env);
    if (url.pathname === '/api/checkout-license') return handleCheckoutLicense(request, env);
    if (url.pathname === '/api/support-chat') return handleSupportChat(request, env);
    if (url.pathname === '/api/support-contact') return handleSupportContact(request, env);
    if (url.pathname === '/api/support-inbox') return handleSupportInbox(request, env);
    if (url.pathname === '/api/status') return handleStatus(request, env);
    if (url.pathname === '/api/features') return handleFeatures(request, env);
    if (url.pathname === '/api/features/vote') return handleFeatureVote(request, env);
    if (url.pathname === '/api/features/comment') return handleFeatureComment(request, env);
    if (url.pathname === '/api/features/admin') return handleFeatureAdmin(request, env);
    // --- RYLI Rewards (host referral program) — see src/rewards.js ---
    if (url.pathname === '/api/rewards') return rewards.handleGet(request, env);
    if (url.pathname === '/api/rewards/enroll') return rewards.handleEnroll(request, env);
    if (url.pathname === '/api/rewards/code') return rewards.handleSetCode(request, env);
    if (url.pathname === '/api/rewards/check-code') return rewards.handleCheckCode(request, env);
    if (url.pathname === '/api/rewards/resolve-code') return rewards.handleResolveCode(request, env);
    if (url.pathname === '/api/rewards/handles') return rewards.handleHandles(request, env);
    if (url.pathname === '/api/rewards/claim') return rewards.handleClaim(request, env);
    if (url.pathname === '/api/rewards/dev-sim') return rewards.handleDevSim(request, env);
    if (url.pathname === '/api/rewards-admin') return rewards.handleAdmin(request, env);
    if (url.pathname === '/api/rewards-admin/mark-sent') return rewards.handleAdminMarkSent(request, env);
    if (url.pathname === '/api/rewards-admin/remove') return rewards.handleAdminRemove(request, env);
    if (url.pathname === '/api/polar/webhook') return rewards.handleWebhook(request, env, ctx);
    // Anything else reaching this script has no matching static file
    // (real pages are served automatically without ever invoking this
    // handler) — hand it to the asset server for the site's real 404 page.
    return env.ASSETS.fetch(request);
  },
  // Daily cron: confirm matured referrals and apply/alert rewards, so a host
  // never has to reopen the page for their free months to land.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(rewards.runDaily(env).catch((e) => console.error('rewards daily failed:', e && (e.message || String(e)))));
  },
};
