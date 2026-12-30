// RYLI marketing site — vanilla JS, no build step, no framework.

// Read once and honoured everywhere below: stagger delays are skipped, and the
// carousel never starts autoplaying. Nothing on this site used to check it.
const REDUCED = window.matchMedia
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- pricing cutover: swap monthly checkout link on/after Jan 7 2027 ----
   The <head> inline script sets <html data-era>. Pre-cutover the monthly button
   points at the OLD $19.99 product (lets trial users lock that price in);
   on/after the cutover it must point at the NEW $24.99 product. Each such button
   carries the new link in data-href-new. This runs BEFORE the referral block
   below so a referral code is appended to the correct (post-cutover) href, and
   before the deferred Polar embed so it initializes with the final hrefs. The
   annual button needs no swap — its card only renders in the "new" era. */
(function () {
  try {
    if (document.documentElement.getAttribute('data-era') !== 'new') return;
    document.querySelectorAll('a[data-polar-checkout][data-href-new]').forEach(function (a) {
      var nu = a.getAttribute('data-href-new');
      if (nu) a.setAttribute('href', nu);
    });
  } catch (e) {}
})();

/* ---------- early-adopter banner: lock in the old price before Jan 7 2027 -------
   Sitewide bar (script.js loads on every page) urging visitors to subscribe at
   $19.99/mo before the raise. Self-expiring on its OWN date check — NOT on
   data-era — so it disappears everywhere on Jan 7, even on pages that don't carry
   the inline era <head> script. Inserted at body top, like the referral banner. */
(function () {
  try {
    if (Date.now() >= new Date(2027, 0, 7).getTime()) return; // past the raise — no bar
    if (document.querySelector('.ea-banner')) return;
    var a = document.createElement('a');
    a.className = 'ea-banner';
    a.href = 'pricing#plans';
    a.innerHTML = '<span class="ea-banner__spark" aria-hidden="true">\u26A1</span>'
      + '<span class="ea-banner__txt"><strong>Early-adopter pricing ends Jan\u00A07.</strong> '
      + 'Lock in $19.99/mo before RYLI Pro goes to $24.99.</span>'
      + '<span class="ea-banner__cta">Lock it in \u2192</span>';
    document.body.insertBefore(a, document.body.firstChild);
  } catch (e) {}
})();

/* ---------- referral share link -> apply the host's discount at checkout -----
   A viewer arriving from a host's share link (ryli.app/?code=XXXX) should get
   that host's 25%-off referral code applied instead of the standard 20% preset,
   and the order must carry the code so the Worker can credit the host. We append
   ?discount_code=XXXX to every Polar checkout button HERE — this whole file runs
   ahead of the deferred Polar embed script, so the embed initializes with the
   already-rewritten hrefs. Polar validates the code itself at checkout; an
   unknown code is simply ignored (viewer falls back to the 20% preset). The
   code is also kept in sessionStorage so it survives homepage -> pricing. */
(function () {
  function normCode(v) { return String(v || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase(); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  var params = new URLSearchParams(location.search);
  var code = normCode(params.get('code') || params.get('ref') || '');
  try {
    if (code) sessionStorage.setItem('ryli_ref', code);
    else code = normCode(sessionStorage.getItem('ryli_ref') || '');
  } catch (e) {}
  if (!code) return;

  // Append discount_code to every Polar checkout button (runs before the embed).
  document.querySelectorAll('a[data-polar-checkout]').forEach(function (a) {
    var href = a.getAttribute('href');
    if (!href || a.dataset.refApplied) return;
    try {
      var u = new URL(href, location.origin);
      u.searchParams.set('discount_code', code);
      a.setAttribute('href', u.toString());
      a.dataset.refApplied = '1';
    } catch (e) {}
  });

  // Confirm it's a real referral code, then show a friendly banner + bump the
  // visible "20%" copy to "25%". Purely cosmetic — the discount already applies.
  try {
    fetch('/api/rewards/resolve-code?code=' + encodeURIComponent(code))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok || !d.valid) return;
        var pct = d.percent || 25;
        showBanner(d.handle, pct);
        bumpCopy(pct);
      }).catch(function () {});
  } catch (e) {}

  function showBanner(handle, pct) {
    if (document.querySelector('.ref-banner')) return;
    var who = handle ? '@' + handle : 'A RYLI host';
    var bar = document.createElement('div');
    bar.className = 'ref-banner';
    bar.innerHTML = '<span class="ref-banner__gift" aria-hidden="true">🎁</span> <strong>'
      + esc(who) + '</strong> sent you <strong>' + pct + '% off</strong> your first month — applied at checkout.';
    document.body.insertBefore(bar, document.body.firstChild);
  }
  function bumpCopy(pct) {
    document.querySelectorAll('a[data-polar-checkout], .discount-badge').forEach(function (el) {
      if (/20\s*%/.test(el.textContent)) el.textContent = el.textContent.replace(/20\s*%/g, pct + '%');
    });
  }
})();

// Anonymous pageview beacon — one fire-and-forget call per real page load.
// Loaded on every HTML page in this site (index/privacy/terms/setup-guide/
// thank-you), so this covers the whole site from one place. Counts raw
// pageviews only: no cookie, no fingerprint, no visitor id is ever created
// or read, no third-party analytics service — matching the same "anonymous,
// aggregate only" stance already documented for the desktop app's own usage
// ping (see /api/ping in the Worker). keepalive:true so the request isn't
// dropped if the tab closes/navigates away before it completes; a failure
// here must never be visible or block the page in any way.
try {
  fetch('/api/visit', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    // Two aggregate fields, both reduced server-side before anything is
    // stored: the referrer is cut down to a bare hostname (never the full
    // URL, which could carry a search query), and the path is stored without
    // its query string. Still no cookie, no id, nothing linking one visit to
    // the next -- this answers "where did people come from and what did they
    // open", which the region counter alone cannot.
    body: JSON.stringify({ referrer: document.referrer || '', path: location.pathname || '/' }),
  }).catch(() => {});
} catch {}

// A phone tap on a download button shares the link instead of downloading a
// Windows installer the phone cannot run. Both the tracker below and the share
// handler further down consult this ONE predicate: they are both on
// document+capture, so whichever registers first wins, and a share must never
// be counted as a download whichever way that falls.
function ryliSharesInsteadOfDownloading() {
  try { return window.matchMedia('(max-width: 720px)').matches; } catch { return false; }
}

// Download intent. Visits and installs were the only two numbers here, which
// makes "hundreds of visits, a handful of installs" impossible to read -- a
// traffic problem and a page problem look identical. This is the step between
// them. Fires on any link to the installer, wherever it appears on the site,
// and never delays or blocks the download itself.
try {
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest && e.target.closest('a[href*="releases/latest/download"]');
    if (!a || ryliSharesInsteadOfDownloading()) return;
    try { fetch('/api/download-click', { method: 'POST', keepalive: true }).catch(() => {}); } catch {}
    // Report the download to the OpenAI (ChatGPT) ad pixel as a LEAD. A free
    // desktop download is a top-of-funnel lead, and lead_created is a web-native
    // base event (confirmed against OpenAI's events API). This deliberately does
    // NOT use app_installed: that base event is mobile-only (the API rejects it
    // unless action_source="mobile_app"), so a website download could never
    // register against it. The { type: 'customer_action' } becomes data.type,
    // the shape lead_created requires. oaiq is defined by the pixel snippet in
    // every page's <head>; guard it in case the pixel was blocked, and never let
    // it affect the download itself.
    try { if (window.oaiq) oaiq('measure', 'lead_created', { type: 'customer_action' }); } catch {}
  }, { capture: true });
} catch {}

// Mobile nav toggle
const nav = document.querySelector('.nav');
const navToggle = document.querySelector('.nav__toggle');
if (nav && navToggle) {
  navToggle.addEventListener('click', () => nav.classList.toggle('is-open'));
  nav.querySelectorAll('.nav__links a').forEach((link) => {
    link.addEventListener('click', () => nav.classList.remove('is-open'));
  });
}

// Carousels — native scroll-snap for touch swipe, JS only drives the
// dots/arrows and keeps the active dot in sync with manual swiping.
document.querySelectorAll('[data-carousel]').forEach((carousel) => {
  const track = carousel.querySelector('.carousel__track');
  const slides = Array.from(track.children);
  const dotsWrap = carousel.querySelector('.carousel__dots');
  const prevBtn = carousel.querySelector('.carousel__arrow--prev');
  const nextBtn = carousel.querySelector('.carousel__arrow--next');

  if (slides.length <= 1) {
    carousel.setAttribute('data-single', '');
    return;
  }

  // SCROLL THE TRACK, NOT THE PAGE.
  //
  // This used to call slide.scrollIntoView(), and scrollIntoView walks UP the
  // tree scrolling every scrollable ancestor it finds -- including the document.
  // block:'nearest' reduces that but does not prevent it, and iOS Safari is
  // especially eager. The symptom was reported from a real phone: scrolling the
  // page vertically would periodically snap back to the carousel, because an
  // autoplay tick fired mid-scroll and the browser obligingly moved the PAGE to
  // bring the next slide into view.
  //
  // scrollTo on the track itself cannot move anything but the track.
  function scrollTrackTo(slide) {
    track.scrollTo({ left: slide.offsetLeft, behavior: 'smooth' });
  }

  const dots = slides.map((_, i) => {
    const dot = document.createElement('button');
    dot.setAttribute('aria-label', `Go to slide ${i + 1}`);
    dot.addEventListener('click', () => {
      scrollTrackTo(slides[i]);
    });
    dotsWrap.appendChild(dot);
    return dot;
  });

  function setActive(index) {
    dots.forEach((d, i) => d.classList.toggle('is-active', i === index));
    // Which slide is current is known only here. Stamping it on the slide lets
    // the overlay-clip logic below stay ignorant of carousels -- and stops the
    // off-screen slide's clip decoding forever in the background.
    slides.forEach((sl, i) => { sl.dataset.active = i === index ? '1' : '0'; });
    if (window.__syncOverlayClips) window.__syncOverlayClips();
  }
  setActive(0);

  function currentIndex() {
    const scrollLeft = track.scrollLeft;
    let closest = 0;
    let closestDist = Infinity;
    slides.forEach((slide, i) => {
      const dist = Math.abs(slide.offsetLeft - scrollLeft);
      if (dist < closestDist) { closestDist = dist; closest = i; }
    });
    return closest;
  }

  function goTo(idx) {
    const clamped = Math.max(0, Math.min(slides.length - 1, idx));
    scrollTrackTo(slides[clamped]);
  }

  let scrollTimeout;
  track.addEventListener('scroll', () => {
    clearTimeout(scrollTimeout);
    scrollTimeout = setTimeout(() => setActive(currentIndex()), 80);
  });

  prevBtn.addEventListener('click', () => { goTo(currentIndex() - 1); restartAutoplay(); });
  nextBtn.addEventListener('click', () => { goTo(currentIndex() + 1); restartAutoplay(); });
  dots.forEach((dot) => dot.addEventListener('click', restartAutoplay));

  // Auto-advance — loops forever, but any manual interaction (arrow, dot,
  // or a real touch swipe on the track) resets the timer so it never fights
  // the user mid-browse. Pauses while the tab/section isn't visible.
  const autoplayMs = Number(carousel.dataset.autoplay);
  let autoplayTimer = null;
  function tickAutoplay() {
    const next = currentIndex() + 1 >= slides.length ? 0 : currentIndex() + 1;
    goTo(next);
  }
  function startAutoplay() {
    if (!autoplayMs || autoplayTimer) return;
    autoplayTimer = setInterval(tickAutoplay, autoplayMs);
  }
  function stopAutoplay() {
    clearInterval(autoplayTimer);
    autoplayTimer = null;
  }
  function restartAutoplay() { stopAutoplay(); startAutoplay(); }

  if (autoplayMs && !REDUCED) {
    let userInteracting = false;
    let paused = false;

    // A REAL pause control. Autoplay that loops forever with only a hover
    // escape is continuous motion a keyboard or touch user cannot stop, which
    // is a genuine accessibility failure rather than a nicety.
    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.className = 'carousel__pause';
    const paint = () => {
      pauseBtn.textContent = paused ? '▶' : '‖';
      pauseBtn.setAttribute('aria-label', paused ? 'Resume slideshow' : 'Pause slideshow');
      pauseBtn.setAttribute('aria-pressed', String(paused));
    };
    pauseBtn.addEventListener('click', () => {
      paused = !paused;
      if (paused) stopAutoplay(); else startAutoplay();
      paint();
    });
    paint();
    if (dotsWrap) dotsWrap.appendChild(pauseBtn);

    // Tabbing onto an arrow used to have the slide yanked out from under you.
    carousel.addEventListener('focusin', stopAutoplay);
    carousel.addEventListener('focusout', () => { if (!paused && !userInteracting) startAutoplay(); });
    // The old comment claimed this already happened. Only the section half did.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopAutoplay(); else if (!paused) startAutoplay();
    });
    track.addEventListener('pointerdown', () => { userInteracting = true; stopAutoplay(); });
    track.addEventListener('pointerup', () => { userInteracting = false; if (!paused) restartAutoplay(); });
    carousel.addEventListener('mouseenter', stopAutoplay);
    carousel.addEventListener('mouseleave', () => { if (!userInteracting && !paused) startAutoplay(); });

    if ('IntersectionObserver' in window) {
      new IntersectionObserver((entries) => {
        entries.forEach((entry) => ((entry.isIntersecting && !paused) ? startAutoplay() : stopAutoplay()));
      }, { threshold: 0.3 }).observe(carousel);
    } else {
      startAutoplay();
    }
  }
});

// Showcase toggles (Hype Meter / Companion, and Stream Store / Themes & FX)
document.querySelectorAll('.showcase-toggle__btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.showPanel;
    // Scope to the owning section. This was a global query, which worked only
    // while exactly one showcase existed on the page — with two, clicking a tab
    // in one would deactivate the other's tabs and blank its panel.
    const scope = btn.closest('section') || document;
    scope.querySelectorAll('.showcase-toggle__btn').forEach((b) => b.classList.toggle('is-active', b === btn));
    scope.querySelectorAll('.showcase-panel').forEach((p) => {
      const on = p.dataset.panel === target;
      p.classList.toggle('is-active', on);
      // REVEAL ON OPEN, do not wait for the observer. A .reveal inside a
      // display:none panel has no box, so it never intersects -- and the
      // observer below is one-shot, unobserving on first hit. Measured: the
      // Stream Store tab opened onto an 860px panel whose content was still at
      // opacity 0. Showing the panel is itself the cue.
      if (!on) return;
      if (p.classList.contains('reveal')) p.classList.add('is-visible');
      p.querySelectorAll('.reveal').forEach((el) => el.classList.add('is-visible'));
    });
  });
});

// Per-child stagger delays, read by the .stagger rule in styles.css. Capped at
// 7 so an eleven-item pricing list does not take two seconds to arrive.
document.querySelectorAll('.stagger').forEach((group) => {
  Array.from(group.children).forEach((el, i) => {
    el.style.setProperty('--d', REDUCED ? '0s' : (Math.min(i, 7) * 0.07) + 's');
  });
});

// Scroll-reveal
const revealEls = document.querySelectorAll('.reveal');
if ('IntersectionObserver' in window && revealEls.length) {
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.12 },
  );
  revealEls.forEach((el) => observer.observe(el));
} else {
  revealEls.forEach((el) => el.classList.add('is-visible'));
}

/* ---------- overlay clips: play only what is actually being looked at ----------
   These are real captures of the running overlay, so they are the heaviest
   things on the page. Three rules decide whether one runs, and all three have
   to agree:

     1. it is on screen,
     2. it is not a carousel slide that has scrolled out of view,
     3. the visitor has not asked for reduced motion.

   Decoding a clip nobody can see costs the same as decoding one they can, and
   a carousel keeps every slide in the DOM -- so without (2) both clips in the
   feature carousel would decode continuously, forever, on every page load.

   Under reduced motion nothing ever plays; the poster is a real frame of the
   same clip with the same alpha, so the page still shows the product. */
(function () {
  const clips = Array.from(document.querySelectorAll('.overlay-clip'));
  if (!clips.length) return;

  const onScreen = new WeakSet();

  function wants(v) {
    if (REDUCED || document.hidden) return false;
    if (!onScreen.has(v)) return false;
    const slide = v.closest('.carousel__slide');
    return !slide || slide.dataset.active === '1';
  }

  function sync(v) {
    if (wants(v)) {
      // play() rejects when the tab backgrounds mid-call, or on a browser that
      // refuses muted autoplay. Neither is worth an unhandled rejection; the
      // poster stays up and the page still reads correctly.
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    } else if (!v.paused) {
      v.pause();
    }
  }

  window.__syncOverlayClips = () => clips.forEach(sync);

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting) onScreen.add(e.target); else onScreen.delete(e.target);
        sync(e.target);
      });
    }, { threshold: 0.4 });
    clips.forEach((v) => io.observe(v));
  } else {
    clips.forEach((v) => { onScreen.add(v); sync(v); });
  }

  document.addEventListener('visibilitychange', window.__syncOverlayClips);
})();

/* ---------- on a phone, the download button sends the link instead ----------
   95% of this site's traffic is mobile, almost all of it from Meta, and RYLI is
   a Windows desktop app. "Download Now" on a phone hands over an .exe the device
   cannot open -- a dead end for nineteen visitors in twenty.

   So below the same 720px breakpoint where the label already changes, the button
   opens the OS share sheet instead. One tap, then Mail, Messages, Notes, Slack
   -- whatever they can open on the PC. Nothing is captured and nothing is sent
   to this server; the share happens entirely on their device.

   Capture phase, and stopImmediatePropagation, specifically so the
   download-click tracker above never sees it. A share is not a download, and
   counting it as one would quietly corrupt the only conversion number there is. */
(function () {
  const DL = 'a[href*="releases/latest/download"]';
  const SHARE_URL = 'https://ryli.app/';
  const SHARE_TEXT = 'RYLI — the OBS overlay and voice co-host for live shows. '
    + 'Open this on your PC to install it.';

  // Keyed off the SAME breakpoint as .cta-narrow, so the button can never say
  // "Get RYLI for PC" while still behaving like a download, or the reverse.
  const isPhone = ryliSharesInsteadOfDownloading;

  function flash(btn, msg) {
    const label = btn.querySelector('.cta-narrow') || btn;
    const was = label.textContent;
    label.textContent = msg;
    setTimeout(() => { label.textContent = was; }, 2600);
  }

  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest && e.target.closest(DL);
    if (!a || !isPhone()) return;

    e.preventDefault();
    e.stopImmediatePropagation();

    if (navigator.share) {
      // A dismissed share sheet rejects with AbortError. That is a person
      // changing their mind, not a failure, so it must not fall through to a
      // clipboard write they did not ask for.
      navigator.share({ title: 'RYLI', text: SHARE_TEXT, url: SHARE_URL })
        .catch(() => {});
      return;
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(SHARE_URL)
        .then(() => flash(a, 'Link copied — open it on your PC'))
        .catch(() => { window.location.href = mailto(); });
      return;
    }

    window.location.href = mailto();
  }, true);

  function mailto() {
    // Last resort: their own mail app, addressed to nobody. They fill in their
    // own address, which is the point -- we never see it.
    return 'mailto:?subject=' + encodeURIComponent('RYLI for my PC')
      + '&body=' + encodeURIComponent(SHARE_TEXT + '\n\n' + SHARE_URL);
  }
})();

// Support help bubble -- loaded as its OWN file (public/support-widget.js) so a
// bug in the widget can never take down the rest of this script (share button,
// carousel, reveals). Deferred + tiny; runs on every page that loads script.js.
(function () {
  var s = document.createElement('script');
  s.src = '/support-widget.js';
  s.defer = true;
  document.head.appendChild(s);
})();
