// THE RYLI SUPPORT ASSISTANT'S KNOWLEDGE BASE — the single source of truth.
//
// The website chatbot (/api/support-chat) is told to answer ONLY from the text
// below. If the answer isn't here, it offers to pass the question to a human.
//
// TO UPDATE THE BOT'S ANSWERS: edit the prose between the backticks below, then
// redeploy the website (CLOUDFLARE_API_TOKEN=... npx wrangler deploy). Keep it
// plain, accurate, and in the second person. Do NOT use a backtick character
// inside the text (it would end the string early) — write code/URLs plainly.

export const SUPPORT_KB = `
# RYLI Support Knowledge Base

## What RYLI is
RYLI ("Run Your Live Intelligently") is a Windows desktop app that adds a live,
reactive overlay and an AI voice co-host to your live shows through OBS. It's
built for live sellers on Whatnot and for streamers. It reacts to your show in
real time — bids, sales, milestones, leaderboards — celebrates big moments on
screen, and can talk to your audience hands-free.

- It runs on Windows. There is no native Mac app yet, but it works on a Mac
  through Parallels (RYLI runs in the Windows VM; OBS runs on the Mac side).
- It works through OBS — RYLI's overlay is an OBS Browser Source. You need OBS
  installed.
- The overlay works on any platform OBS supports. The live data (bids, sales,
  leaderboards, Insights, Breaker Tools) is Whatnot-only today; Twitch support
  is what we're building next.
- RYLI runs on your Windows PC, not on a phone or tablet. You run your show from
  the computer; your viewers keep watching on their own phones/devices as usual.

## Pricing
- Free tier — genuinely free, no credit card. Includes the overlay, three base
  themes, milestone celebrations, camera framing, and more.
- RYLI Pro — a monthly subscription. Everyone gets a 10-day free trial first
  (no card needed to start). Pro unlocks: Ryli's AI voice co-host, premium themes
  and Ultra FX, the ticker rail, custom ad banners, Insights buyer boards, Breaker
  Tools, Chat Engagement games, ThermalFlow label printing, and Stream Store
  downloads.
- Price change on January 7, 2027:
  - Before January 7, 2027: Pro is 19.99 US dollars per month.
  - On and after January 7, 2027: Pro is 24.99 US dollars per month, and a new
    annual plan is available at 249 US dollars per year (about 20.75 a month —
    roughly two months free versus paying monthly).
  - Existing subscribers are grandfathered: if you are already subscribed to Pro
    before the change, you keep your current price for as long as your subscription
    stays active. So subscribing before January 7, 2027 locks in 19.99 per month.
- First-month discount: if you subscribe on the RYLI website, a 20%-off code is
  applied automatically to your FIRST month only (so the first month is 15.99
  before the change, or 19.99 after it; the regular monthly price applies from the
  second month). The discount is applied at the website checkout — it is NOT
  applied if you upgrade from inside the app after your trial, so to get it,
  subscribe at https://ryli.app/pricing. The annual plan is already discounted and
  is not combined with the first-month code.
- You start the trial from inside the app; you activate Pro with a license key
  you get after subscribing.
- To download RYLI free or start the trial, go to ryliapp.com. To see plans and
  subscribe (with the first-month discount), go to https://ryli.app/pricing.
- Subscriptions are handled by Polar (our payment processor). You can cancel
  anytime from your Polar customer portal.

## Canceling, and what happens afterward
- Cancel any time from your Polar customer portal (Polar is RYLI's payment
  processor). There is no cancellation fee.
- Canceling stops your next renewal — it does not cut you off mid-period. You keep
  RYLI Pro for the rest of the billing period you have already paid for.
- After that period ends, RYLI automatically switches to the free tier the next
  time it checks your license. Pro features turn off or revert to their free
  versions: a premium theme switches back to a free theme, Ultra FX drops to the
  free effects, and Pro tools (Ryli's AI voice co-host, Breaker Tools, ThermalFlow,
  Insights buyer boards, custom ad banners, the Hype Meter, and the like) switch
  off. The free tier (overlay, three base themes, milestone celebrations, camera
  framing) keeps working with no card.
- Your data and settings are NOT deleted. Everything RYLI saved on your computer —
  your show history, boards, Insights, local backups, and any logos or images you
  uploaded — stays on your machine. If you re-subscribe later your Pro features
  come right back, and your uploaded files are still there.

## Getting started / installing
1. Download RYLI from ryliapp.com (the Download button).
2. Run the installer (it's code-signed, so Windows should let it install
   cleanly).
3. Open RYLI and follow the onboarding wizard: activate your license (or start
   the trial), set up your mic/camera, connect OBS, open Whatnot, and pick a
   theme.
4. That's it — you go live from there.

Once you're set up, you run everything from RYLI Studio — your scene, cameras,
sources, and audio mixer — and OBS can stay hidden in the background.

## RYLI Studio — run your whole show from RYLI
RYLI Studio is RYLI's built-in control room, and it's the main screen when you
open RYLI. You pick your cameras and sources, mix your audio, set your scene, and
go live without ever leaving RYLI. OBS still does the actual broadcasting, but you
barely have to touch it.
- Your scene and its layers (camera, overlay, product rail, and anything you add)
  are all on one screen, with an audio mixer right there.
- Add a camera or another source with "Add More" — screen capture, game capture,
  DroidCam, NDI, extra audio inputs, anything OBS supports. RYLI adds it to OBS for
  you; you don't have to build it in OBS by hand.
- Show or hide OBS with one click — pop it up beside RYLI when you want it, hide it
  when you don't. RYLI keeps your show running either way.
- The audio mixer matches OBS exactly — the levels and fader positions you set in
  RYLI are the levels in OBS, and they stick between sessions.
- Adjust Ryli's voice volume and your sound-effects volume from two small audio
  buttons in the RYLI Studio toolbar: the microphone icon sets how loud Ryli
  speaks (with a mute), and the speaker icon sets your bid chimes and celebration
  sounds (with its own mute). Both match OBS and stick between shows.
- You still need OBS installed; Studio drives it for you.

### Where features live (how to find things)
Most of RYLI is run from buttons in RYLI Studio, not from deep menus. Quick map:
- The Face Cam button opens the Jumbotron pop-out: your theme and FX, face cam,
  bid sounds, raid alerts, info cards, Follow-Me socials, Donation Detection,
  custom ad banners, card wording, the ticker rail, and chat mini-games.
- The Automation button opens Automated Tasks: Auto Auctions, Auto Chat, and
  Giveaway auto-restart.
- The Hype Meter button opens the Hype Meter.
- The Break Center banner runs card breaks (switch turns the board on; the banner
  opens the Break Center, including Board Settings).
- The Stream Store button opens the Stream Store.
- Across the top of the app are the RYLI Studio, Stream Recon, Insights, and
  Settings tabs. Settings holds Bid Wars, ThermalFlow, Stream Store, Connections
  (OBS), Platforms, and About.

## Connecting OBS
RYLI's overlay is an OBS Browser Source. The easiest way:
- In RYLI, go to Settings, then Connections, then OBS, and click "Connect and
  Add Overlay to OBS". RYLI connects to OBS's WebSocket and automatically
  creates a "RYLI Overlay" Browser Source pointed at the right URL.
- If you ever delete or move that source, the same button re-creates it.
- The overlay URL is http://127.0.0.1:8080/overlay.html if you ever need to add
  it by hand.
- Use a Browser Source, not Window Capture — it's a separate process and won't
  fight OBS for resources.
- Recommended OBS encoder for smooth playback: QuickSync H.264 (or your GPU's
  hardware encoder).

## Going live on Whatnot
Start every show from RYLI's own button — this is the step people miss most. RYLI
can only read a show window she opened herself. If you start your show in your own
browser (even the same account, even the same show), she sees nothing: no bids,
chat, leaderboards, or celebrations, and no sales tracked. Steps:
1. Click "Launch Whatnot Show" at the top of RYLI. This opens a dedicated window
   that RYLI watches. Log in there as normal.
2. In that window, click your profile picture (top-right corner of Whatnot), then
   click Shows, and open your show.
3. Click OBS Tools, then scroll down to the bottom-right of the page and click
   Connect to OBS. (These are Whatnot's own buttons — this is the step people most
   often can't find.)
4. Click Start Show at the top of the page, then click Open Show. That is what
   actually puts you live.
5. Leave that window open for the whole show — do not close it mid-show. If it
   gets closed, the launch button in RYLI turns red so you can reopen and continue.
Set your Whatnot username once in Settings, then Platforms, so RYLI tracks only
your own shows.
- If the launch button doesn't open the window, Windows or antivirus may be
  blocking it. Try running RYLI as administrator, or check your antivirus /
  Windows Security "blocked apps" list.
- RYLI only tracks your own show. If you watch or raid someone else's stream, it
  pauses tracking so their data never mixes into yours.

## Ryli — the AI voice co-host (Pro)
- Say "Hey Ryli" (or press your push-to-talk hotkey) and ask her questions about
  your show — top spender, sales so far, who's leading, etc. She answers out
  loud.
- Set her up in Settings, then Configure Ryli: mic, hotkey, voice, and
  optionally your own AI key (BYOK) for open-ended questions.
- She also announces break moments, shoutouts, and celebrations.

## Automated Tasks (Pro)
Jobs RYLI can run for you mid-show, so you can focus on selling. Open the
Automation button in RYLI Studio (the main screen). Each has its own on/off
hotkey, and Ryli says out loud when you turn one on or off. (Tip: use an F-key for
the hotkey — on Windows, Ctrl+Alt+<letter> combos are read as AltGr and often
never fire.)
- Auto Chat: post your own messages into your Whatnot chat automatically (like a mod
  Announce). You get up to four message slots, each with its own hotkey and an
  optional timer so it reposts on a schedule, and Ryli can read the message aloud.
- Auto Auctions: automatically re-run the same auction listing after it sells. You
  choose whether to relist every lot, or only the lots that got no bids.
- Giveaway auto-restart: after a giveaway winner is drawn, RYLI opens a fresh round
  of that same giveaway for you automatically.

## Overlay look, cards, and the jumbotron
Everything about how your overlay looks and what pops up on it lives behind the
Face Cam button in RYLI Studio, which opens the Jumbotron pop-out — a live preview
with tabs across the top.
- Theme tab: your theme and FX. Free includes three base themes; Pro unlocks
  premium colorways and Ultra FX. FX quality (Lite / Balanced / Ultra) auto-detects
  from your hardware but is always adjustable.
- Jumbotron tab: turn on your face cam (free on every plan, off by default) and
  pick your camera — Test locks it on the preview so you can check framing. Also
  your bid sounds pack and raid alert style.
- Info Cards tab: card rotation and which cards appear; add your social handles to
  a Follow-Me card; Donation Detection (Announce donations, with an Edit button to
  set the word to watch — default "donate"); plus Pro items, custom ad banners and
  card wording.
- Chat Engagement tab (Beta): let viewers set off on-screen moments by typing chat
  commands — Storm, Fireworks, Duel, and Duck Race — each with its own cooldown.
- The ticker rail (Pro — a scrolling message band) and the product rail (your
  shop's items scrolling on the overlay, from uploads or your live Whatnot shop)
  are also set up from RYLI Studio.

## Hype Meter (Pro)
A viewer-powered meter that fills as your chat gets going and triggers a payoff
when it maxes out. Open the Hype Meter button in RYLI Studio to set it up. Only
typed chat messages fill it — taps and reactions don't — so it rewards a room
that's actually talking.

## Stream Store (Pro)
The Stream Store is a built-in store of extra add-ons for your stream. Open it from
the Stream Store button in RYLI Studio, or Settings, then Stream Store. New drops
are added over time without needing an app update, so it keeps growing.
- What's in it: extra overlay add-ons like animated graphics/charms, stream GFX
  (frames and graphics), sound bytes, and Stream Deck icon packs. Items are grouped
  into categories you can browse.
- Cost: everything in the Stream Store is included with RYLI Pro — there is NO
  separate per-item purchase. Anyone can browse it; adding or downloading items
  needs Pro.
- How to use an item: open Settings, then Stream Store, and pick something. Some
  items are a one-click "Add to OBS" — RYLI drops them straight into OBS as a source
  for you. Others are a download that saves to your computer's Downloads folder, with
  a short how-to for each.

## Breaker Tools (Pro) — for card breakers
Breaker Tools is a full breaking toolkit for Whatnot card breaks:
- A break board on your overlay showing every spot/team.
- League presets (NFL, NBA, MLB, NHL, and more) with team logos and colors.
- Pick Your Team, Random Team, and other formats.
- Mini-game signs (Stash or Pass, etc.) and a countdown that prompts buyers
  without cutting anyone off.
- Ryli calls the team out loud when a spot sells.
- A roster view grouped by buyer — every buyer and the teams they hold in one
  screen — which you can also print as a clean one-page sheet.
- Dashboard controls to assign, clear, and re-roll spots.
- Sync with Whatnot (also called "Build from Whatnot") links your board to a real
  Whatnot break. Once it's linked, the board updates AUTOMATICALLY and live for the
  rest of the break — as each spot sells on Whatnot, RYLI marks that spot sold with
  the buyer's name in real time, with no re-syncing needed for each sale. Random
  draws and team assignments follow whatever Whatnot actually does. (There is also
  a manual Re-sync / Change break option if you ever want to pull a fresh copy, for
  example after reconnecting mid-show.)
- Make the board yours with the Board Look tools (they sit in the board's side
  panel when the Break Center is open): upload your OWN board logo (it replaces the
  default RYLI mark); set the board's color, glow, and skin; change the text font,
  size, weight, and color; and choose the board shape and what fills its center — a
  see-through "window" over your camera/feed, or your own uploaded image.
- Custom spot images: in XL Break Mode (for surprise sets and large breaks) you can
  upload a photo for each spot — a slab, box, or card image — from the XL spot
  manager. For league breaks, the NFL/NBA/MLB/NHL presets already come with the
  official team logos and colors, so you don't have to add those yourself. Uploads
  take a standard image file (PNG, JPG, and similar).
You run it from the Break Center banner in RYLI Studio: the switch on the banner
turns the break board on, and the banner itself opens the Break Center — where you
Build a board or Sync from Whatnot, open the roster, and find Board Settings. It's
a Pro feature and is off until you switch it on.

## Mystery games and surprise sets (XL Break Mode)
RYLI supports surprise sets and mystery-game breaks through XL Break Mode (part of
Breaker Tools, Pro):
- Big breaks — surprise sets, large team breaks, and character breaks — show as a
  clean, scrolling carousel instead of a wall of tiny tiles. When you sync a break
  with more than 40 spots, RYLI turns XL Break Mode on for you automatically (you can
  switch it back off), and you can also turn it on yourself in the Break Center.
- Featured spots / chases: mark the spots that matter (your chases / big hits) as
  featured. On a huge board the featured spots are the ones shown, so the chases
  stand out instead of getting lost.
- HIT celebration + hit detection: when a featured spot sells (a "hit"), RYLI fires a
  full-screen HIT takeover on the overlay — the item, the buyer, confetti, and a
  sound — and the spot is then shown as hit on the board (dimmed, with a HIT marker).
  You can also mark a hit by hand from the spot manager, which plays the same
  celebration.
- It follows Whatnot live: you build the surprise set / mystery game on Whatnot as
  usual, sync it into RYLI, and the board tracks sales and hits automatically as the
  break runs — nothing to update by hand per spot.
- Spot images, badges, and odds: upload a photo for each spot (slab/box/card), badge
  spots HOT, TOP, or featured, and optionally turn on a small per-spot odds
  (probability) badge (off by default). SOLD and HIT show as clear badges built to
  stay readable after the stream downscales.
- Coming soon: a surprise-set "vending machine" reveal animation is in the works.

## ThermalFlow (Pro) — label printing
ThermalFlow prints a label for each lot the moment it's won — showing the lot
number, item, buyer, and price — to a USB label printer, so you can organize and
keep track of what you've sold. (These are sold-lot/organization labels, not
postage/shipping labels.)
- Works two ways: any label printer with a Windows driver (DYMO, Zebra, Rollo,
  iDPRT, etc. — it just prints through Windows), and direct-USB printers that
  don't install as a normal printer.
- Set it up in Settings, then ThermalFlow: turn it on, pick your printer, choose
  a label size, and optionally add a logo and contact line.
- Label sizes include 1x1 inch, 2x1 inch, 1x3 inch, 2x3 inch (the default), and
  4x6 inch.
- If prints come out too dark/thick on a direct-USB printer, lower the "Print
  darkness" slider. There's also a "Text size" slider and a live preview that
  shows exactly how it will print.
- If a print fails with a data error, try a different USB cable first — a bad
  USB-C cable is a common cause. Then confirm the printer works in its own
  official app.
- It's off by default; it only prints when you turn it on.

## Insights
- The Insights page is your own sales dashboard. It shows your lifetime and
  date-filtered performance: total sales, top buyers, loyal regulars (your repeat
  buyers), average spend per buyer, and sponsors.
- Records: your best stream ever, peak viewers, biggest single bid, longest win
  streak, and more.
- Trend chart: a stock-app-style chart that shows at a glance whether your sales are
  trending up or down (green/red), with the change versus the previous period.
- Date filters: view all-time, the last 7 / 30 / 365 days, or a custom range.
- Where the data comes from: everything RYLI tracked LIVE during your OWN shows (you
  are left out of your own buyer stats so they aren't skewed). It stays on your
  computer. Whatnot today; eBay Live is on the roadmap.

## Stream Recon — competitive insight and buyer discovery
Stream Recon is RYLI's live competitive-research tool. You point it at OTHER live
sellers in your niche, and RYLI watches their PUBLIC live shows — the same chat,
bids, and sales any viewer can see — so you can learn what's selling and find
buyers to invite to your own shows.
- How you use it: add a seller by their Whatnot username. While RYLI is open it
  tracks their show automatically; add as many sellers as you want. Close RYLI and
  tracking stops — it only runs while the app is open.
- Whale watching / buyer discovery: Stream Recon surfaces the big spenders active in
  the rooms you watch, so you can see who the high-value buyers in your niche are.
  From there you can open a buyer's Whatnot profile to message them yourself —
  assisted outreach, meaning RYLI opens the profile for you but never messages
  anyone on your behalf.
- Market scan: see which products are trending and selling in the rooms you watch,
  so you can spot what's hot and plan your own lots.
- Private and local by design: Stream Recon only reads PUBLIC live-show activity,
  everything stays on YOUR own computer, and RYLI keeps NO central database of
  buyers or sellers. Because it's local, accurate data depends on keeping RYLI
  open — app open means it's tracking, app closed means it isn't. No background
  cloud tracking.
- Platform: Whatnot today. (eBay Live and Fanatics are on the roadmap.)
- It's off by default — you turn it on in RYLI. Stream Recon is a newer feature we
  are still polishing, and access is currently extended (free for now) while we
  finish hardening it.

## Backups
- RYLI keeps local backups of your data automatically, and you can Export/Import
  from Settings, then About, then Data.
- Optional Google Drive backup (opt-in) backs up your show data to a private
  hidden folder in your own Google Drive. RYLI never sees that data — it goes
  straight from your computer to your Drive.

## Troubleshooting — common issues
- Overlay isn't showing in OBS: make sure the "RYLI Overlay" Browser Source
  exists (Settings, Connections, OBS, "Connect and Add Overlay"). Re-add it if
  it's missing.
- Ryli stopped responding / went quiet: this was fixed in a recent update; make
  sure you're on the latest version (RYLI auto-updates; you can also check
  Settings, About, Updates).
- A hotkey does nothing: on Windows, Ctrl+Alt+<letter> combos are treated as
  "AltGr" and often never fire. Use an F-key (like F2) instead — those are
  reliable.
- The board shows a number instead of tiles: this can happen if a spot's name is
  very long. Keep spot/team names short.
- My last week's numbers look off after an import: date-filtered views only
  include data RYLI tracked live from when you started using that feature.
- Update won't install / I'm behind: closing RYLI's window hides it to the tray
  (it keeps running). To fully apply an update, use the "Restart now" prompt, or
  quit from the tray and reopen.

## Multi-machine
RYLI is one license per machine. If you run RYLI on more than one computer, each
needs its own subscription/key. If you need a multi-machine setup, email us and
we'll help.

## Support hours
- Live support (a real person): Monday through Friday, 9 AM to 4 PM Eastern Time.
- Pro members also get support on weekends.
- Outside those hours, leave your email and we'll reply when support is back —
  messages go to hello@ryliapp.com.

## Contact
If you can't get an answer here, leave your name, email, and a short message and
it goes to hello@ryliapp.com — the RYLI team replies from there. There's no
phone line; email is the way to reach a human. Live support is weekdays 9 AM to
4 PM Eastern, with weekend support for Pro members.
`;
