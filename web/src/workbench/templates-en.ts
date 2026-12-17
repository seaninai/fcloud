// English prompts for the template library (see templates.ts for the Chinese originals).
// Keys are template ids; wiring into the UI lives elsewhere.
//
// 原文的 [变量] 一一对应成 [English variable]（同一变量每次拼写一致，前台表单靠它去重），
// 示例变量写成 [e.g. ...]；颜色 / 尺寸 / 时长 / 文件路径 / 技术名词与 ${COMMON_*} 的接法
// 都和中文模板保持一致。货币示例用 €（产品面向欧洲）。

export const COMMON_SITE_EN = `
Common requirements:
- Pure static site: output goes in dist/ (entry dist/index.html), every asset uses a relative path, no external CDNs; draw images with CSS/SVG or use flat colour placeholders, never hotlink stock photos.
- It has to look good on desktop 1440 and mobile 390: single column on mobile, no horizontal scrolling, font size ≥ 14px, tappable areas ≥ 40px.
- English typesetting: system sans-serif stack for the font, body line-height 1.6, 60–75 characters per line, headings weight 600–700.
- Restrained motion: transform/opacity only, respect prefers-reduced-motion.
- Rewrite all copy from the variables I gave you as natural English; no English placeholders and no Lorem ipsum.`;
export const COMMON_GAME_EN = `
Common requirements (web game):
- Pure static single page: output in dist/ (entry dist/index.html), relative paths, no external CDNs or web fonts; draw every graphic, character and effect in code (Canvas / SVG / WebGL), no stock images. If you need a library, install it with npm and bundle it into dist.
- A complete game flow: start screen (game name, one line on how to play, controls, a Start button) → in-game (HUD: score / lives / progress) → pause (Esc or P, auto-pause when the window loses focus) → results (this run, best score, Play again). Store the best score in localStorage.
- Main loop on requestAnimationFrame with a frame delta dt, so speed doesn't depend on refresh rate; cap dt at 50ms so nothing teleports after switching tabs.
- Playable with a desktop keyboard and on a phone touchscreen: a virtual stick or buttons on mobile, the canvas scales to the screen with no scrollbars, and nothing stretches in portrait or landscape.
- Sound effects synthesised live with Web Audio (no audio files), a mute toggle in the top-right, and no sound until the first click.
- Gradual difficulty: a newcomer can get the hang of it in the first 30 seconds, then the pressure builds; a run lasts 2–5 minutes.
- Respect prefers-reduced-motion: turn off screen shake and flashes.
- Build in steps: first get a minimal playable version (start, control, end) built into dist, then rebuild after each feature you add, so running out of time never leaves you with nothing to deliver.
- Play it yourself before delivering: start, controls, scoring, losing and restarting must all work, with no console errors.`;
export const COMMON_SLIDES_EN = `
Common requirements:
- Deliver a real PowerPoint file (.pptx, 16:9), not a web page: every slide has a title + 2–5 bullets; use a table or a chart when there is data, never fill a slide with text.
- Deck font: Noto Sans CJK SC (it also covers Latin glyphs). Write the copy from the variables I gave you in formal, concise English; no placeholder text.
- "About N slides" allows ±1 slide; adjust the layout at most once, do not keep tweaking to land exactly on N slides.
- The first slide is the cover; the total slide count includes the cover and the closing slide.`;
export const COMMON_VIDEO_EN = `
Common requirements:
- Deliver a real mp4 (H.264, 30fps) at dist/video.mp4; a web animation or a GIF does not count.
- 720p only: portrait 720×1280 or landscape 1280×720, matching the aspect ratio stated above.
- Video font: Noto Sans CJK SC (it also covers Latin glyphs). Do not load fonts, images or music from the network; draw every graphic element in code.
- Every animation is frame-driven: each scene needs an explicit start frame and end frame, no sudden jump in the middle of a scene.
- Hold the last frame for 0.3–0.5 seconds before ending, so the final scene is not cut off.`;

export const PROMPTS_EN: Record<string, string> = {
  'game-sky-courier': `Make me a 3D flying web game called "[Game name, e.g. Cloud Courier]".

Gameplay: the player flies a paper plane between floating islands above a sea of clouds at dusk, delivering letters. A run lasts 3 minutes; flying through glowing rings scores points and adds time, and hitting an island or dropping below the clouds costs a heart (3 in total).
- Level: procedurally generated floating islands (low-poly, grass and a small lighthouse on top), with rings laid along a winding route; later rings get smaller and the route gets steeper.
- Flight feel: W/S or ↑/↓ to pitch, A/D or ←/→ to turn (with automatic banking), Space to boost (the boost bar drains and slowly refills); the plane has inertia and a smooth third-person follow camera that lags slightly in turns. On mobile, drag on the left half of the screen to steer and hold a button bottom-right to boost.
- Consecutive rings build a combo multiplier (×2 / ×3); the HUD shows score, time left, hearts and combo, with an arrow at the screen edge pointing to the next ring.
- Collectibles: occasional "envelopes" for bonus points.

Visuals: three.js (installed with npm and bundled), a warm orange-to-deep-purple dusk sky gradient, layered clouds (stacked translucent planes or particles are fine), fog that fades distant islands, and a fading trail behind the plane. Low-poly with soft lighting throughout; frame rate first, holding 60fps on an ordinary laptop (keep polygon counts down, merge island geometry).${COMMON_GAME_EN}`,
  'game-neon-survivor': `Make me a top-down survivor-style web game called "[Game name, e.g. Neon Survivor]".

Gameplay: the player holds out for 5 minutes in a neon city square. You only move; weapons fire on their own, and monsters pour in from off-screen in growing, tougher swarms.
- Movement: WASD / arrow keys; on mobile, a virtual stick appears wherever you press.
- Weapons (auto-fire): you start with an energy bolt aimed at the nearest enemy; level-ups unlock orbiting blades, an area pulse, homing missiles and a piercing laser, each up to level 5.
- Progression: enemies drop XP crystals that are pulled in when you get close; each level-up pauses the game and shows three cards to pick from (new weapon / weapon upgrade / passive: move speed, pickup range, regeneration, cooldown reduction), chosen with keys 1/2/3 or a click.
- Enemies: at least 4 kinds (slow and tanky, fast and fragile, ranged spitters, ones that split), an elite every minute and a boss at minute 5; hundreds on screen must stay smooth (object pools + a spatial grid for collisions).
- Getting hit gives brief invulnerability and a red edge flash; HUD: health bar, XP bar and level, timer, kill count. The results show survival time, kills and the upgrades picked.

Visuals: Canvas 2D, a neon grid on a dark navy ground, the player and enemies as glowing geometric shapes (stroke + shadowBlur glow), bullets with trails, particle bursts on kills; the camera follows the player over an endlessly tiled map.${COMMON_GAME_EN}`,
  'game-star-defense': `Make me a vertical space shooter web game called "[Game name, e.g. Star Ring Defense]".

Gameplay: the player flies a fighter defending a ring-shaped space station against 9 waves, with a boss every 3 waves.
- Controls: arrow keys / WASD to move with automatic fire; Space for a screen-clearing bomb (2 per run); hold Shift for precise movement (slower, with the hitbox shown). On mobile, drag the ship with a finger (the ship sits just above the finger so it isn't hidden) and double-tap for a bomb.
- Enemy formations: straight dives, sine-wave snakes, flanking circles, and turrets that stop to fire fans of bullets; bullets need clear colours and shapes, and the player's hitbox is smaller than the ship.
- Bosses: three different bosses, each with 2–3 phases (new bullet patterns below half health), a health bar and an entrance warning.
- Power-ups: weapon level (single → double → spread → laser, up to 4 levels, dropping one level when hit), shield, bomb refill.
- Scoring: points for kills, and grazing (bullets brushing past) gives bonus points and builds a multiplier. HUD: score, multiplier, lives (3), bombs, wave.

Visuals: Canvas 2D, a deep-space background with three parallax star layers and slowly drifting nebulae; ships drawn as geometric shapes with glowing outlines, explosions with particles + a shockwave ring + light screen shake; when a boss enters, the background dims and a warning banner scrolls.${COMMON_GAME_EN}`,
  'game-mushroom-td': `Make me a tower defense web game called "[Game name, e.g. Mushroom Forest Defense]".

Gameplay: a winding forest path crosses the map and monsters walk along it towards the village; the player builds towers on the open ground beside the path. 12 waves in total, and every monster that gets through costs the village life (20 points).
- Towers (at least 4 kinds, 3 levels each, upgradable and sellable for a 70% refund): a fast single-target archer tower, a splash-damage cannon, a slowing frost tower and a lightning tower that hits everything in a line. Selecting a tower shows its range circle and upgrade cost.
- Enemies: normal, fast, armoured (reduced physical damage), flying (ignores the path, only some towers can hit it) and a boss (last wave); each has a health bar.
- Economy: kills earn gold, and calling the next wave early before it starts gives bonus gold; the next wave's make-up is shown in advance.
- Controls: click / tap open ground for a build menu, click a tower for upgrade / sell; 1× / 2× speed, Space to pause. Menu buttons are at least 44px on mobile.
- Results: a win shows stars (3/2/1 by remaining life), a loss shows which wave you reached.

Visuals: top-down Canvas 2D in a warm storybook style — grass with mottled patches and little flowers, a sandy path with soft edges, towers and monsters as rounded shapes (mushroom houses, wooden towers, little slimes, little bats); projectiles leave trails and hits pop floating damage numbers.${COMMON_GAME_EN}`,

  'perfume-product-page': `Make me a single-page site for one perfume.

Brand: [Brand]
Fragrance name: [Fragrance name]
Scent line: [e.g. Amber and iris, only up close]
10ml price: [10ml price]
50ml price: [50ml price]
100ml price: [100ml price]
Three-bottle discovery set price: [Discovery set price]

Visual direction: a soft editorial look in blush pink and amber gold, like a spread in a fragrance magazine. Draw every visual with CSS/SVG, no linked images.
Palette: background #F7E4E0, light surface #FDF8F5, one step deeper #EFCFC9, primary accent #C9863B, pale gold #E0B273, secondary accent #9C7F96, body text #4A3833, secondary text #A98F88. No pure black, no neon, no glassmorphism.
Type: headings in a serif system stack ("Iowan Old Style", "Source Serif Pro", Georgia, serif), italic only for the fragrance name; body in a sans-serif system stack; small labels 11–12px, uppercase, letter-spacing 0.18em.
Radii: buttons and labels are 999px pills, panels and images 18px; there are no square-cornered cards on the page.

Page structure:
1. Header 64px: serif wordmark on the left; four anchors on the right (Scent / Top, heart, base / How to wear / Who wears it) plus an amber pill "Buy a bottle". After 80px of scroll it gains an 85% light surface, a blur and a fine blush rule.
2. Hero split left and right: on the left a small label, the fragrance name (very large serif italic, clamp 4rem–7rem), the scent line, two short paragraphs, two buttons; on the right a CSS-drawn amber bottle: a rectangular glass body built from layered linear-gradients for glass highlights and amber translucency, a deep amber cap, a blank beige label, standing on blush silk folds drawn with radial/conic-gradients. The bottle parallaxes slightly with scroll (0.06) and eases from 1.03 back to 1 on load.
3. Mood strip: one row of three CSS still-life cards (blush silk, amber resin, iris), all in the same warm tone, with 12px captions.
4. Scent pyramid: an inline SVG triangle in three tiers (top / heart / base), colour running from pink to amber; when it reaches 40% of the viewport the three tiers unfold left to right in sequence (scaleX 0→1, 900ms), then the two ingredient pills beside each tier slide in and are joined to that tier by 1px gold lines; three poetic lines on the left brighten with the active tier.
5. How to wear: two suggestions separated by hairline rules, serif 22px plus sans-serif 14px explanation.
6. Sizes: three pills (10ml / 50ml / 100ml, showing [10ml price] / [50ml price] / [100ml price]), clicking cross-fades the price (serif 32px, 300ms); "Add to bag (demo)" shows one small line in place: "Demo button, no checkout". Beside it a 1:1 cap close-up (CSS drawn) and a discovery-set card (three small bottles plus [Discovery set price]), with the same demo note.
7. Reviews: three short serif italic quotes, hairline dividers, bylines in small sans-serif; labelled "Sample reviews".
8. Footer: the wordmark plus one line, "Fictional brand; copy and prices are examples."

Animation uses transform/opacity only and respects prefers-reduced-motion. Rewrite all copy as natural English from the variables; leave no placeholder copy.
(Layout adapted from the VibeFather free template Perfume Product Page, CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/); rewritten and with all assets redrawn in code.)${COMMON_SITE_EN}`,
  'sushi-omakase-restaurant-website': `Make me a booking-driven site for a high-end sushi counter (omakase), single page.

Restaurant name: [Restaurant name]
City and address: [City, address]
Seats: [Seats]
Chef: [Chef name]
Price per person: [Price per person]

Visual direction: lacquer black + cedar + a touch of amber gold. Quiet luxury: restrained, generous whitespace, separated only by hairlines and light; no large-radius cards, no glowing gradients, no illustrated figures. Draw all food imagery with CSS/SVG, no linked photos.
Palette: page base #0D0B09 (a near-black with warm brown in it, not pure black), solid surface #171310, hairline #6B4A2F (45% opacity), wood #A9805B, the single accent #C8873A, hover #E3A85C, body text #EDE6DB, secondary text #9A8F83.
Type: headings in a serif system stack ("Iowan Old Style", "Source Serif Pro", Georgia, serif), body in a sans-serif system stack; small labels 12px, uppercase, letter-spacing 0.18em. Radii are close to zero: controls 2px, images 0.

Page structure:
1. Header 72px: the wordmark (serif, slightly wide tracking) plus four anchors (The room / This season / The chef / Finding us) and a hairline "Reserve". After 80px of scroll it gains a dark solid surface, a blur and a cedar hairline.
2. Full-screen hero: a diagonal charcoal-to-transparent scrim over the whole screen, and as the background a CSS-drawn dark wooden counter with one warm shaft of light from the top left; two nigiri drawn with CSS/SVG (vinegared rice ovals plus tuna / white fish slices, a few highlights) sit in the lower part of the frame, offset to the right. Text bottom left: a small label "[Seats] seats at the counter", a very large serif headline (e.g. "Eight seats. One taste a season."), an intro of at most about 90 characters, two links. On load the background eases from 1.06 to 1 and the text lines rise in 120ms steps.
3. The room: text left, scene right. The right side is a CSS-drawn wooden counter, two low lamps and a wall, bleeding off the right edge of the viewport; the left side has the headline "Quiet is the luxury", two short paragraphs and a small set of figures (seats / two seatings a night / years the chef has been at the counter).
4. This season: headline "Eight pieces, one at a time." A sticky vertical progress line with 8 small square ticks on the left; 8 courses stacked vertically on the right (number, serif course name, one line of description), fading in and moving up 28px when they reach 25% of the viewport; the tick closest to 40% of the viewport turns amber and ticks already passed stay at 50% amber. Each course has a small CSS/SVG ingredient or sushi illustration to its right.
5. The chef: mirrored layout, a CSS-drawn silhouette of two hands shaping nigiri on the left (abstract geometry is fine), on the right the headline "[Chef] shapes every piece" plus two paragraphs of background and one serif pull quote.
6. Reserve: headline "Choose a seat at the counter". On the left, the two seatings (17:30 / 20:00), [Price per person], free cancellation up to 72 hours ahead; on the right, three steps: date pills (the next 5 days, horizontally scrollable), two seating pills, then 44px seat squares generated from [Seats] (8 by default, 4 per row then wrap; taken seats render in dark wood and are not clickable). Once a seat is chosen, a confirmation card fades in below: date, time, seat number, party size, price. Front-end state only, nothing is submitted to a backend.
7. Finding us: three columns (address / opening hours / contact email), each with a hairline icon; below them 3 always-open short questions (no accordion).
8. Footer: cedar hairline plus the wordmark plus one line, "[Seats] seats, this season only" plus anchors. Write all copy from the variables; leave no placeholder copy.
(Layout adapted from the VibeFather free template Sushi Omakase Restaurant Website, CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/); rewritten and with all assets redrawn in code.)${COMMON_SITE_EN}`,
  '3d-photo-gallery': `Make me an immersive online photography exhibition (single page).

Archive name: [Archive name]
Exhibition title: [Exhibition title]
Four gallery names: [Gallery 1], [Gallery 2], [Gallery 3], [Gallery 4]
Collection note: [one line, e.g. early photography, 1841–1900]

Visual direction: a pitch-black corridor, framed vintage photographs, museum wall-label typography. Every photograph is generated procedurally in the browser with Canvas (sepia / cyanotype tones, abstract landscapes and textures, with grain); no linked images; no people, no brands.
Palette: background #0B0A09, panel #15130F, frame #2A241D, primary text #ECE4D6, secondary #8F877A, hairline rgba(236,228,214,0.14), the single accent #C99A5B (progress, cursor, active numbers).
Type: headings in a serif system stack ("Iowan Old Style", "Source Serif Pro", Georgia, serif), body in a sans-serif system stack, numbers and labels in a monospace system stack; small labels 11px uppercase, letter-spacing 0.16em. Radius 0, pill buttons excepted.

How to build it: Canvas 2D plus perspective projection for the corridor, no three.js / WebGL.
- 24 works in 4 galleries, 6 per gallery. Each work pre-renders an offscreen canvas of roughly 640×480 (the same sepia / cyanotype tones and grain), with slightly different aspect ratios.
- The camera only moves along z: wheel / drag / touch swipe write the target position, the current value damps toward it (lambda≈5) and coasts a little after release.
- Every frame, compute each work's relative z (modulo a length L so the loop never ends), scale and shift it horizontally by f/z, then sort by depth and draw frame, photo and wall label; close work stays sharp, distant work is darker and smaller.
- The four gallery titles float in the corridor (large serif italic plus small monospace), fading with relative depth.
- Corner HUD: top left the brand plus the exhibition title; top centre a "current gallery" rolling number; top right "Index" and "About"; bottom a 140px progress line plus a scroll hint (fades out for good after 6 units of travel).

Page elements:
1. Index panel (slides in from the right, 440px, full width on mobile): four groups of works, number + title + year; click a row and the camera flies to that work.
2. About panel: also slides in from the right, one paragraph about the archive plus one line of copyright.
3. Work detail: click a photograph in the scene and the camera flies to it in 1.2s; 8vh black bars top and bottom, a text column on the left (gallery / number, large serif title, maker, date, process, collection and credit), "View original" at the bottom.
4. Lightbox: full screen on a 96% black ground, image contain, monospace caption at the bottom; left and right arrow keys step through all 24 works, Esc closes, clicking the image zooms 2× (click again to reset).
5. Mobile: the HUD narrows to 18px padding and the detail text sits on a gradient under the photo; swipe left and right to browse, swipe up and down to walk the corridor.

Animation is only the per-frame Canvas redraw plus a little opacity/transform; respect prefers-reduced-motion (no inertia, no auto-walk, the camera cross-fades in 0.35s instead, grain holds still). All text in English; titles, makers and dates can be invented but must be labelled "sample collection".
(Layout adapted from the VibeFather free template 3D Photo Gallery, CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/); rewritten and with all assets redrawn in code.)${COMMON_SITE_EN}`,
  'techno-club-night-event-page': `Make me an event page for a fictional Friday techno night at a club (single page, no real tickets sold).

Event name: [Event name]
Venue and city: [Venue, city]
Time: [e.g. every Friday 22:00–04:00]
Lineup: [4 fictional DJ names]

Visual direction: acid poster. Fluorescent acid green + electric violet + black, enormous heavy headlines, chrome rings, like a screen-printed poster pasted up in a subway station. Draw every graphic with CSS/SVG/Canvas; no photos, no real artists, no brands.
Palette: acid green #C6FF00 (large fields with black type), electric violet #8B00FF (large fields with white type), black #080808 (poster ground, type on acid green), white #FFFFFF (type on violet and black), chrome #C5D0DB (decorative metal bands only, never body copy). Type must sit on solid fields to hold contrast.
Type: headlines in an extra-bold system sans-serif stack ("Arial Black", "Helvetica Neue", sans-serif, weight 900, letter-spacing -0.03em), body and labels in a monospace system stack; body 16px, line-height 1.6; headlines 120–144px on desktop and 64–72px on mobile, set over three lines. Radii: big blocks 0, controls 6px, decorative rings 999px.

Page structure (a split poster, left and right):
1. Hero: 45% acid green on the left, 55% electric violet on the right, the whole block on black. Left: brand plus four anchors at the top; below, small labels (Every Friday / 22:00–04:00 / 18+), a three-line monster headline (e.g. "Let the room / find / its pulse"), one intro line, two buttons. Right: a CSS-drawn cluster of crossed chrome ellipse rings and waveform rings (conic/linear-gradients plus rotation plus masks), with a black playback panel layered over the lower part.
2. Playback panel (the centrepiece): load no audio file at all. Synthesise an 8-second 132 BPM loop live with the Web Audio API (kick + low sawtooth + light-noise hi-hat); paused by default, and only when the user presses "Play loop" is an AudioContext created and playback started; alongside it a volume slider, a time progress bar and a waveform / spectrum toggle. Drive a Canvas waveform from AnalyserNode data and flatten the waveform while paused. State plainly "Synthesised preview, not a real track".
3. Lineup: a whole block of acid green with black type. Four large table rows: enormous outlined numbers, a time label, the DJ name, one line of style description, and a "signal badge" drawn from violet geometric shapes; hover shifts the row 3px to the right and underlines it.
4. Venue: violet ground, white type. On the left an SVG simplified floor plan (entrance / main floor / water point / quiet room / accessible route, 5 clickable areas); click an area and the card on the right switches its name, location and note. The selected area fills acid green with black type.
5. Ticket estimate: black ground, white type. Three tiers (early bird / standard / door) as acid green, violet and chrome blocks; picking a tier opens a drawer on the right: a 1–6 quantity stepper, unit price, total, and one line "Demo, no real order is created". The drawer closes and focus returns to the button that opened it.
6. Entry rules: a large acid green block with black type, four hard rules (18+, consent, prohibited items, strobe lights); below, 4 expandable questions (native details is fine).
7. Footer: black ground, brand, one line "Fictional event, no real tickets", anchors.

Motion: the chrome rings rotate slowly with playback only; the waveform moves only with real audio data; no automatic flashing or strobing. Everything respects prefers-reduced-motion (decorative rings freeze, the waveform shows a steady level).
(Layout adapted from the VibeFather free template Techno Club Night Event Page, CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/); rewritten and with all assets redrawn in code.)${COMMON_SITE_EN}`,
  '3d-cathedral-light-tour': `Make me a first-person architectural tour of a Gothic cathedral (single page).

Brand / project name: [Brand]
Building name: [Building name]
Building type: [e.g. Gothic cathedral]
Audience: [e.g. someone curious about architecture with no background]

Visual direction: a Gothic nave drawn entirely in code, with a day's light moving across the stone. Everything drawn with Canvas 2D perspective plus inline SVG; no three.js, no textures, no photos, no people.
Palette: background and deepest shadow #12110F, panel #1B1916, primary text #F2ECE1, stone #B8AA93, secondary text #A69B8B, the single interaction accent #D8B26E (active station, slider, buttons, light rays), four stained-glass colours #A83B4B / #3D628E / #4C8078 / #D9A44A (glass and floor projections only).
Type: headings in a serif system stack ("Iowan Old Style", "Source Serif Pro", Georgia, serif), body in a sans-serif system stack, numbers / times / dimensions in a monospace system stack; body 16–17px, line-height 1.65. Radii: buttons 2px, note cards 6px, large blocks 0.

How to build it:
- A 500vh scroll shell with a 100vh sticky stage inside; Canvas fills the ground, with a black-to-transparent gradient running left to right over it so the text stays readable.
- Draw a nave you can advance through with Canvas 2D: perspective grid floor, rows of clustered piers on both sides, pointed-arch arcades, a rib vault, a stained lancet window at the far end. All geometry from polygons/paths plus perspective scaling, drawn sorted by z; don't reach for a real 3D engine.
- Map scroll progress 0 / 0.2 / 0.4 / 0.6 / 0.8 / 1 to 6 camera stations (e.g. threshold → nave → piers → vault → lancet window → pool of light on the floor), interpolating camera position and orientation; no timer drift; don't hijack the wheel and don't add scroll snapping.
- Each station has a note card on the left: number, serif title, two short paragraphs, a "Continue" button (scrolls to the next station); cards fade in and move up as the station changes.
- Fixed top nav: brand, building-type label, anchors (Tour / Light / Notes). At the bottom a 140px progress line plus the current station number.

Other page sections:
1. Light study: a time slider 06:00–20:00 (15-minute steps) plus three presets (Early morning / Noon / Dusk). One time value simultaneously changes the sky colour, the stained-glass brightness, the coloured floor projection polygons and the sun angle in the SVG section drawing on the right; the numbers update instantly, the visual change transitions over 180ms. Slider and section drawing sit side by side, not inside a glass card.
2. Architecture notes: six rows (piers / pointed arch / rib vault / lancet window / side aisle / floor), each row: number, term plus one sample dimension, two sentences of explanation, a "Back to the tour" button. Highlight the row when the matching station is in view.
3. Closing: "Follow one ray of light and you have read the whole room" plus a restart button (time back to 16:30, view reset).
4. Footer: brand, building name, one line "Fictional building, dimensions are examples".

Animation is only 160–220ms opacity / at most 6px of movement; Canvas redraws only on scroll or slider changes. Under prefers-reduced-motion, entrance animations and dust are off and scrolling switches straight between the six discrete views. Write the copy as natural English from the variables.
(Layout adapted from the VibeFather free template 3D Cathedral Light Tour, CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/); rewritten and with all assets redrawn in code.)${COMMON_SITE_EN}`,
  'snow-globe-toy': `Make me a snow globe toy you can shake in the browser (single page).

Brand: [Brand]
Collection name: [Collection name]
Main headline: [e.g. Shake out a small miracle]
Three tiny worlds: [World 1], [World 2], [World 3]

Visual direction: a handmade object standing in a deep pine-green room. Glass sphere, walnut base, brass nameplate; quiet, tactile, precise. No photos, no generated bitmaps; the sphere, the base and the three tiny worlds are all drawn with CSS/SVG/Canvas, no three.js.
Palette: room ground #0B1917, solid surface #132B26, raised surface #1B3932, hairline #315047, primary text / snow #F3EFE3, secondary #B8C8BE, brass #D2A85F, walnut #5C3828, ice blue #C4E7E9, warm window #F2C477, dark red #9A4A44 (lighthouse stripes and doors only).
Type: headlines and world names in a serif system stack ("Iowan Old Style", "Source Serif Pro", Georgia, serif), body and controls in a sans-serif system stack; radii: stage and workbench 18px, dialog 12px, buttons 10px, scene picker 8px.

Layout (three columns on desktop): the left column is the intro (small collection label, oversized H1, one paragraph on how to play, three numbered hints), the middle is the stage (at least 560px tall, dark radial gradient, the sphere about 88% of its height), the right column is the workbench. Mobile: compressed intro → 340px stage → workbench, stacked in that order and scrollable.

Sphere:
- One circular glass-sphere container: radial-gradient for glass thickness and highlights, a 1px ice-blue edge, the current world inside, and a Canvas snow particle layer clipped by the sphere on top.
- The three worlds have different CSS/SVG silhouettes: a timber cabin (pitched roof, warm windows, chimney), a reef lighthouse (striped tower, rotating beam, breaking waves), a small town (blocks of different heights, window dots, street lamps). Switching cross-fades in 240ms plus a 0.97→1 scale; glass and base stay put.
- Base: a walnut-gradient round plinth plus a brass ring plus a nameplate on the front (canvas or DOM text showing the message, up to 56 characters).
- Dragging the sphere tilts it with pointer movement (up to ±18°) and a damped spring returns it on release; drag velocity feeds the snow particles. Snow particles use Canvas: about 220 flakes, gravity plus slight lateral noise plus collision with the inner wall, settling in 4–8 seconds.
- "Shake" button: three decaying impulses within 1.1 seconds, and the button label temporarily reads "Shaking..."; "Let it snow" gives the particles an immediate downward velocity. Pressing S while the sphere has keyboard focus also shakes it.

Workbench:
- "Choose a world": three 64px option buttons, each with an inline SVG thumbnail, a name and a small type line; the selected state uses a 2px brass outline, a raised surface and a check icon (never colour alone).
- "Nameplate message" input with the initial value "Sweet dreams tonight", written to the nameplate live; truncated past 56 characters with a counter shown.
- "How to play" button opens a dialog: three steps (shake / switch world / leave a message), Esc closes it, focus is trapped, focus returns to the button on close.
- One footer line: "Fictional snow globe, every image drawn in code".

Motion: buttons and inputs change colour over 120–160ms; scene switch 240ms; respect prefers-reduced-motion (no automatic snowfall, no beam rotation, no spring return, colour changes only).
(Layout adapted from the VibeFather free template Snow Globe Toy, CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/); rewritten and with all assets redrawn in code.)${COMMON_SITE_EN}`,
  'hot-air-balloon-rides-website': `Make me a booking site for dawn hot-air balloon flights (single page).

Brand: [Brand]
Flight region: [Region]
Maximum guests per basket: [Guests]
Shared flight price: [Price]
Gift card price: [Gift card price]

Visual direction: the sky 20 minutes before dawn, peach pink into pale lilac. Light, soft, a little poetic. Draw every visual with CSS/SVG (sky gradients, clouds, ridge lines, balloons, meadow); no linked photos; no real brand printed on the balloons.
Palette: Dawn Peach #FFC9B3 at the top of the gradient, Dawn Lilac #C9A8E0 at the bottom, Sky Cream #FFF9F3 for the page ground and cards, Dusk Plum #46365B for headings, body copy and hairlines, Apricot #EE8A63 for the primary button, focus states and balloon patterns, Morning Gold #F2C94C for accents (times, stars, the gift-card ribbon).
Type: headings in a serif system stack ("Iowan Old Style", "Source Serif Pro", Georgia, serif), body and UI in a sans-serif system stack; body line-height 1.8. Radii: cards and frames 24px, buttons and pills 999px, inputs 12px.

Page structure:
1. Header 80px, absolutely positioned over the hero: serif wordmark on the left, four anchors in the middle (Flights / Packages / Weather / Gift cards), an apricot pill "Book a flight" on the right; after 24px of scroll it gains a translucent cream ground, a blur and a violet hairline; on mobile it folds into a menu drawer.
2. Full-screen hero: one fixed oversized peach-pink → pale-lilac gradient (background position drifting slowly over 32s), with 4–5 CSS/SVG balloons of different sizes on top (radial-gradient envelopes, small square baskets, hairline ropes), two of them bobbing gently; at the bottom an SVG ridge / mist band transitions into the page ground. Bottom-left text block: a small label "[Region] dawn flights", a two-line headline (e.g. "Before the sun / we rise slowly"), one paragraph, two buttons, and a small today's-wind card.
3. Flight timeline: a 1px violet horizontal rule running through four steps (05:30 meet / 05:50 inflate / 06:20 lift off / 07:10 land and toast), a small CSS illustration above each step, the times in small gold type; on scroll-in the rule draws from left to right and the four steps rise with a 100ms stagger.
4. Packages: three cream cards (Shared dawn / Private basket for two / Valley explorer), the middle one raised 16px with a lilac outline plus a "Most popular" ribbon; each card lists price, duration, what is included and a "Choose this" button that scrolls to the form and preselects the package.
5. Gift card: one split card rotated -1° overall, with balloons and a horizon drawn in CSS on the left and a gold ribbon reading "Give a sunrise"; on the right [Gift card price], printable, valid all year, and a "Choose gift card" button.
6. Weather notes: headline "What makes a good flying morning". Four cards plus four hand-drawn line SVG icons (wind, dry air, visibility, cloud base), one plain-language line each; small note underneath "Example conditions; we confirm by phone the night before".
7. Booking form: headline "Book a flying morning". Above the form, pills showing the chosen package / gift card (removable); fields: name, email, guest stepper (1–[Guests]), month pills (April–October, multi-select, up to 3), flight slot (First light / After sunrise). On submit, store it in localStorage and show a confirmation card (nothing is really sent).
8. FAQ: 4 accordions (what to wear / children / weather cancellations / cancellation policy).
9. Footer: the gradient closing into pale lilac, the brand, the address, one line "Bookings on this demo site live in your browser only", anchors.

Animation uses transform/opacity only and respects prefers-reduced-motion (gradient static, balloons still, scroll reveals shown outright).
(Layout adapted from the VibeFather free template Hot Air Balloon Rides Website, CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/); rewritten and with all assets redrawn in code.)${COMMON_SITE_EN}`,
  'y2k-chrome-fashion-drop-page': `Make me a Y2K-style limited clothing drop page (single page, front-end demo only).

Brand: [Brand]
Drop name: [Drop name]
Drop time: [e.g. this Friday, 17:00]
Pieces per style: [Pieces]
Location: [Location]

Visual direction: a liquid chrome wordmark on black plus cyan / pink / lilac glows and a sticker collage. Loud, glossy, a little cocky; every garment and ornament drawn with CSS/SVG/Canvas, no linked photos, no real brands.
Palette: Void #07060D page ground, Ultraviolet #160B36 for the detail and rules sections, Electric Cyan #27F2FF, Hot Pink #FF2FB3, Lilac #B79CFF, Acid Yellow #E8FF3A (small sticker areas only), Chrome Light #F2F5FC primary text, Steel #A9B0C6 secondary text. Holographic gradient = cyan → lilac → pink → acid.
Type: headlines and the wordmark in an extra-bold system sans-serif stack ("Arial Black", "Helvetica Neue", sans-serif, weight 900), body in a sans-serif system stack, countdown / prices / sizes / labels in a monospace system stack; labels 12px uppercase, letter-spacing 0.08em. Radii: buttons and pills 999px, product cards 28px, inputs 16px.

Page structure:
1. Floating pill header (16px from the top, centred, max 1120px wide, 56px tall): cyan pixel star plus brand on the left; four anchors in the middle (Pieces / Sizes / Styling / Rules); monospace countdown (days:hours:minutes:seconds) plus a holographic "Join" button on the right. It shrinks to 48px after 80px of scroll; on mobile only brand and Join stay.
2. Hero: full-screen black, with three radial glows layered on top (cyan top left, pink bottom right, lilac top centre, drifting slowly over 18s) plus a pale-lilac perspective floor grid across the lower half. In the middle, the liquid chrome wordmark: layered text-shadows / a holographic background-clip:text gradient plus a slight skew for the extruded metal look, tilting ±0.14 rad with pointer movement and swaying slowly on a sine curve on touch. Under the wordmark: the drop name, one line "Four pieces, [Pieces] of each, no restock when they're gone", four countdown pills (days / hours / minutes / seconds, digits sliding in from -12px when they change). 4–6 pixel stars and stickers scattered around (CSS drawn, they pop on hover).
3. Marquee strip: holographic ground, black type, rotated -1.5°, looping "the drop name · 1 OF [Pieces] · No restock · Friday 17:00 · Last drop sold out in 4 min 12 sec"; 28s linear scroll, pauses on hover, still under reduced-motion.
4. Piece carousel: headline "Four pieces. One batch. No restock." Four 3:4 cards (abstract CSS silhouettes of a jacket / dress / bag / cap with cyan and pink rim light), each with a sticker, the name, a monospace price, one line about the fabric and a stock row (cyan dot "In stock" / pink dot "Only 2 left"). Mouse-drag horizontal scroll, arrow buttons, scroll-snap; cards tilt ±6° with the pointer and carry a holographic sweep.
5. Piece detail and sizes: ultraviolet ground. The large image on the left sits in a pill window with a title bar (the title bar shows the product slug plus .view), and four 64px thumbnails below switch the piece; on the right a monospace "PIECE 0X / 04", the piece name, price, description, four spec lines and size pills (XS–XL, sold-out sizes struck through), popping to 1.08× and settling when selected; "Join the waitlist" at the bottom scrolls to the form. Switching pieces cross-fades the image over 240ms and slides the text 12px.
6. Styling strip: four blocks in a row (two CSS garment scenes, one cyan block with a wireframe globe and a monospace annotation, one pink block with a pixel star), 560px tall on desktop and 420px on mobile, horizontally scrollable.
7. Waitlist: holographic gradient ground plus a black pixel star. On the left the headline "Get in line before the countdown hits zero" plus one line "3482 people are ahead of you"; on the right a 480px black pill window whose title bar reads join_the_line, showing the chosen piece thumbnail, name, size and price; enter an email, tick "I know this is a demo", and on submit a ticket is generated with a queue number (e.g. #3483) and the drop time, stored in localStorage, the ticket dropping in from -24px with a slight rotation and a pixel-star burst (no burst under reduced-motion).
8. Rules: ultraviolet ground, headline and wireframe globe on the left, 4 accordions on the right (when it opens / can I buy more than one / sizes / pickup), the first one open by default, buttons carrying aria-expanded.
9. Footer: a holographic hairline across the top, an oversized outline wordmark (-webkit-text-stroke 1.5px chrome, transparent fill) spanning the full width; three columns below (studio address / contact email as plain text / pickup times) plus one line "Demo site, no real orders".

Animation uses transform/opacity/background-position only; respect prefers-reduced-motion (wordmark still, marquee still, digits switch instantly, glows don't drift).
(Layout adapted from the VibeFather free template Y2K Chrome Fashion Drop Page, CC BY-NC 4.0 (https://creativecommons.org/licenses/by-nc/4.0/); rewritten and with all assets redrawn in code.)${COMMON_SITE_EN}`,
  'cafe-warm': `Make me an intro website for a cafe.

Store name: [Store name]
City / address: [Address]
Signature drinks: [2–3 signature drinks]
Opening hours: [Opening hours]

Page structure (single page, top nav with anchor links):
1. Hero: the store name in large serif type + one warm tagline + two buttons, "See the menu" and "Get directions"; on the right, a cup of coffee drawn in CSS with rising steam (drifting slowly).
2. Our story: three short paragraphs (where the beans come from, how we roast, what the space feels like), with a hand-drawn-feeling timeline.
3. Menu: "Coffee / Tea / Sweets" tab switching; each entry has a name, a one-line flavour note and a price, and signature items get an "Owner's pick" badge.
4. Opening hours and location: today's row is highlighted; an address card + a "Copy address" button (with a confirmation after copying).
5. Inverted dark block: one customer note as a large pull quote.
6. Footer.${COMMON_SITE_EN}`,
  'saas-swiss': `Make me a marketing website for a SaaS product.

Product name: [Product name]
One-line positioning: [Who it helps and what problem it solves]
Three core features: [Feature 1], [Feature 2], [Feature 3]
Pricing: [Pricing and differences for Free / Pro / Team]

Page structure:
1. Top nav (logo, product, pricing, docs, sign in, "Start free").
2. Hero: left-aligned oversized headline + one subtitle line + two buttons; below it, a full-width product interface built in HTML/CSS (sidebar, list, detail panel), whose rows slowly cycle through the selected state on their own.
3. Customer wall: 6 text logos in grey.
4. Features: a 2×3 grid, each cell with a line-art SVG icon + heading + two lines of explanation; plus one split left/right deep-dive feature section.
5. Pricing: three tier cards, the middle one recommended; a monthly / yearly toggle that shows the amount saved.
6. FAQ: 6 expandable items.
7. Bottom call-to-action + footer (four columns of links).${COMMON_SITE_EN}`,
  'ai-launch': `Make me a launch page for an AI product.

Product name: [Product name]
What it does: [One line, e.g. turns a sentence into a cinematic short film]
Three capabilities: [Capability 1], [Capability 2], [Capability 3]

Page structure:
1. Full-screen hero: a Canvas blob of slowly flowing magenta-to-purple-to-cyan gradient light + fine noise; the product name in oversized type sits on top of the image, with a one-line description and "Join the waitlist" / "Watch the demo" below.
2. Numbers: three oversized figures (e.g. 4K / 12 seconds / 60 frames) with small monospace captions.
3. Capabilities: three large blocks alternating left and right, each with a 16:9 "frame" (CSS gradients + animation standing in for a render in progress), a heading and a description.
4. Work strip: a horizontally scrolling row of 16:9 cards that scale up on hover.
5. Waitlist form: email + a use-case dropdown, client-side validation, a success state after submit, stored in localStorage.
6. Footer.${COMMON_SITE_EN}`,
  'portfolio-brutal': `Make me a personal portfolio website.

Name: [Your name]
Role: [e.g. graphic designer / brand designer / photographer]
Selected work: [4–6 project names + year + one line each]
Contact: [Email / social handles]

Page structure:
1. Hero: the name in huge type filling one line (allowed to be cut off by thick black rules), a block of orange beside it holding the role; the current time in the top right (monospace, updating every second).
2. Work: a numbered list 01/02/03..., each row is project name + type + year; on hover the whole row flips to black background with white type and a colour block preview floats next to the cursor.
3. Work detail: click opens a full-screen overlay, a large colour-block "image" on the left and background / my role / outcome on the right in three paragraphs.
4. About: one paragraph about myself + one serif italic pull quote.
5. Contact: an oversized email address that copies on click.${COMMON_SITE_EN}`,
  'devtool-terminal': `Make me a website for a developer tool.

Tool name: [Tool name]
What it does: [One line, e.g. one-command local-to-cloud database sync]
Install command: [e.g. npm i -g dbsync]
Three selling points: [Selling point 1], [Selling point 2], [Selling point 3]

Page structure:
1. Hero: heading + description + a command bar with "Copy install command" on the left; on the right, a realistic terminal window looping a demo: the command typed character by character, then coloured output (progress bar, success tick, elapsed time).
2. Selling points: three columns, each with a small code snippet (line numbers and syntax colours) plus a description.
3. Comparison table: us vs the traditional way (speed, setup effort, price), using ✓ / ✗ and monospace figures.
4. Changelog: version number + date + list of changes (added / fixed / breaking changes tagged in different colours).
5. Footer: GitHub, docs, community links.${COMMON_SITE_EN}`,
  'dashboard-data': `Make me a data dashboard page (with mock data).

Business: [e.g. e-commerce ops / retail sales / course signups]
Key metrics: [4 metrics, e.g. revenue, orders, AOV, conversion rate]

Page structure:
1. Left nav (Overview / Channels / Users / Settings); a segmented time-range control at the top (7 days / 30 days / 90 days), and switching it updates every number and chart.
2. Four metric cards: value + period-over-period change (green up, red down) + a mini sparkline.
3. Trend chart: hand-built SVG line + area, with a crosshair and a value tooltip on hover.
4. Channel mix: an SVG donut chart + legend; a week × 24-hour activity heatmap grid.
5. Detail table: sortable, searchable, paginated.
The data is generated in data.js from a fixed seed so it looks the same on every open; no chart library is used.${COMMON_SITE_EN}`,
  'blog-glass': `Make me a personal home page that doubles as a blog.

Name: [Your name]
One-line intro: [Who I am and what I do]
Posts: [3–5 post titles + one-line summary] (if I have none, make up a few plausible ones based on my role)

Page structure:
1. Home: a serif-headline self-introduction + an avatar (a circle with the first letter of the name) + social links; below, three frosted-glass cards under "Currently working on".
2. Post list: title, date, reading time, tags, grouped by year.
3. Post page (opened from the list, hash routing): narrow reading column, table of contents floating on the right, styled blockquotes and code blocks, "Previous / Next" at the end.
4. Subscribe box: email input, stored in localStorage on submit with a confirmation.${COMMON_SITE_EN}`,
  'app-glass': `Make me a landing page for a mobile app.

App name: [App name]
What it helps users do: [One line]
Three highlights: [Highlight 1], [Highlight 2], [Highlight 3]

Page structure:
1. Floating pill navigation.
2. Hero: heading + description + two download buttons, App Store and Android (glass treatment), on the left; on the right, a phone built in HTML/CSS showing the app home screen (cards, progress ring, bottom tab bar) that tilts slightly with the pointer.
3. Highlights: three glass cards, each with a small slice of the interface.
4. How it works: three steps joined by connector lines.
5. Reviews: horizontally sliding review cards (avatar initial, star rating, review).
6. Download section + footer.${COMMON_SITE_EN}`,
  'event-playful': `Make me an event signup page.

Event name: [Event name]
Date and place: [Date, time, venue / online]
Theme: [Theme in one line]
Speakers: [Names and titles of 2–4 speakers]

Page structure:
1. Hero: the event name in large type + the theme + date and place + a live countdown (days / hours / minutes / seconds) + "Sign up now"; colourful geometric stickers float around it.
2. Highlights: three figures (attendees / sessions / duration), each in a different brand colour.
3. Agenda: a timeline with morning / afternoon switching.
4. Speakers: coloured round avatars (initials), name, title, talk title.
5. Signup form: name, phone number, company, role (dropdown), with client-side validation; on submit show a success card and store it in localStorage.${COMMON_SITE_EN}`,
  'firm-paper': `Make me a website for a professional services firm (for example accounting / law / consulting / financial planning).

Company name: [Company name]
Services: [3–4 main services]
City: [City]
Key numbers: [e.g. clients served, years active, assets managed]

Page structure:
1. Hero: a large serif headline + description + "Book a consultation" on the left; on the right, a refined report interface built in HTML (monospace figures, a small sparkline).
2. Services: four white cards, each with one line of value + three bullet points.
3. Numbers: three large figures + short captions (counting up as they come into view).
4. Cases: two case studies, problem → approach → outcome (outcomes stated as numbers).
5. Team: 4 members (initial avatars, role, credentials).
6. Booking form: name, phone, type of need, preferred time; show a confirmation after submit and store it in localStorage.${COMMON_SITE_EN}`,
  'shop-swiss': `Make me an e-commerce website for a small shop (a demo, with no real payments).

Store name: [Store name]
What we sell: [Product category]
Products: [6–9 product names + prices]

Features:
1. Home: brand banner + category entry points + a product grid (product images drawn in CSS/SVG, name, price, "Add to cart").
2. Filter and sort: filter by category, sort by price.
3. Product detail overlay: large image, description, option selection, quantity.
4. Cart slide-out panel: increase, decrease, remove, total; stored in localStorage so it survives a refresh.
5. Checkout page: shipping details form + order summary; on submit show "Order placed (demo)".${COMMON_SITE_EN}`,
  'explainer-cinema': `Make me an interactive explainer page that makes one concept clear.

Topic: [The concept, e.g. compound interest / black holes]
Reader: [Who the reader is, e.g. high-schoolers / beginners]

Structure:
1. Hero: a counter-intuitive question as an oversized headline, over a Canvas animation related to the topic.
2. 4–6 chapters that advance as you scroll: each chapter has one plain-language explanation + one hands-on mini demo (a slider for a parameter, a button to see the change), built with Canvas or SVG.
3. Each chapter ends with one "Remember this" line.
4. Ending: a 3-question multiple-choice quiz (shows right or wrong plus an explanation immediately after answering) + further reading.${COMMON_SITE_EN}`,
  'deck-report': `Make me a work report deck.

Report topic: [e.g. Q3 2026 business review]
Presenter / department: [Presenter name and team]
Key numbers: [3–5 core numbers]
Main results: [3 items]
Issues and next steps: [2–3 items]

Slides: cover → agenda → key numbers (table) → 3 slides of results (one result per slide, each with a chart) → issue analysis → next steps plan (express the timeline as bullets) → support needed → closing slide.${COMMON_SLIDES_EN}`,
  'deck-pitch': `Make me a startup pitch deck.

Project name: [Project name]
One-line intro: [Who we serve and what we offer]
Problem to solve: [Pain point]
Market size: [Number]
Business model: [How it makes money]
Team: [Core team members]
Fundraising need: [Amount and use of funds]

Slides: cover → problem → solution → product demo (key points + a table describing the interface) → market size (chart) → business model → competitor comparison (table) → traction and numbers → team → fundraising plan → contact details.${COMMON_SLIDES_EN}`,
  'deck-lesson': `Make me a lesson deck.

Course: [Course name and chapter]
Students: [Grade level / background]
Key points: [3–4 key points]

Slides: cover → learning objectives → 2 slides per key point (an explanation slide + a worked-example slide) → 2 quiz slides (questions plus the key answer points) → summary → homework. Use tables or charts for the diagrams.${COMMON_SLIDES_EN}`,
  'deck-launch': `Make me a product launch deck.

Product name: [Product name]
Core selling points: [3 items]
Key specs: [Spec list]
Price and availability: [Price and date]

Slides: opening (product name + one subtitle line) → why we built it → one slide per selling point (big headline + bullets) → spec comparison table → use cases → pricing and editions → availability date → closing slide.${COMMON_SLIDES_EN}`,
  'deck-data-review': `Make me a data analysis review deck.

Analysis topic: [e.g. why channel conversion dropped in September 2026]
Analysis period: [e.g. 2026-08-01 to 2026-09-30]
Core metrics: [Metric 1], [Metric 2], [Metric 3]
Preliminary finding: [One line, e.g. short-video channel dwell time fell 38%]

Slides: cover → the three questions this analysis answers → metric overview (table: metric / this period / last period / change) → trend chart (weekly or daily; describing the shape in a table is enough) → per-channel comparison (table) → one slide for each of the two likely causes (each with one chart + supporting evidence) → other hypotheses ruled out → conclusion → recommended actions (ordered by priority, with owner and timing) → closing slide.
Requirement: every conclusion must be followed by one piece of data that supports it; mark unsupported guesses separately as "to be validated" and do not mix them into the conclusions.${COMMON_SLIDES_EN}`,
  'deck-onboarding': `Make me an onboarding deck for new hires.

Company / team: [Company or team name]
Role: [e.g. front-end engineer]
To do in the first week: [3–5 items]
Processes they must know: [e.g. code review, time off, expenses]

Slides: welcome slide (one welcome line + the new hire's name) → what our business is (one slide that explains who we serve and what we do) → team and how we work together → first-week task list (arranged by day, in a table) → 3 slides of everyday processes (one process per slide, using numbered steps) → common tools and account requests → 6 FAQs (question-and-answer table) → who to ask when something comes up (list the contact role by type of issue) → closing slide (one encouraging line).
Tone: friendly, no corporate-speak; write each process step as "who does what first" so a new hire can follow it directly.${COMMON_SLIDES_EN}`,
  'deck-brand': `Make me a brand proposal deck.

Brand / product name: [Brand or product name]
Target audience: [e.g. 25–35 year olds living alone in a big city]
Feeling we want to convey: [Keyword 1], [Keyword 2], [Keyword 3]
Budget and timeline: [e.g. 3 months, €40k]

Slides: cover (brand name + one-line positioning) → where we are now (current state and problems, with a table comparing current vs desired) → target audience profile (one slide with three traits + one quote in the audience's own words) → brand positioning (one line + three supporting words) → 2 visual direction slides (one each: color and type recommendations, graphic and photography style, using color blocks and written description instead of images) → tone of voice (what to say / what not to say, comparison table) → launch rhythm (three months in phases, as a timeline table) → budget allocation (table) → success metrics → closing slide.
The proposal should make it obvious at a glance what this brand wants to become; avoid piles of adjectives and make each slide carry a single judgement.${COMMON_SLIDES_EN}`,
  'deck-quarterly-plan': `Make me a quarterly plan deck.

Team / project: [Team or project name]
Quarter: [e.g. Q1 2027]
Quarterly goals: [1 primary goal + 2 secondary goals]
Available people: [e.g. 4 engineers, 1 designer]
Known constraints: [e.g. depends on an upstream API that only ships in March]

Slides: cover → last-quarter review (hit / missed, in a table) → this quarter's primary goal (one line + how it is measured) → goal breakdown (split the primary goal into 3 deliverables, in a table: deliverable / owner / definition of done) → milestone timeline (by month or by fortnight, expressed as a table) → resources and staffing (table) → dependencies and risks (each risk paired with one mitigation) → what we are not doing this quarter (list 3 things explicitly) → closing slide.
Requirement: every goal needs a verifiable definition of done (a number or an inspectable state); do not write things like "keep improving" that cannot be accepted or rejected.${COMMON_SLIDES_EN}`,
  'doc-weekly': `Write me a Word weekly report.

Name / department: [Name and team]
Period: [Date range]
Completed this week: [Key points]
Key numbers: [Numbers]
Issues hit: [Issues]
Next week's plan: [Plan]

Format: title + basic-information table; four second-level headings "Completed this week / Key numbers / Issues and risks / Next week's plan"; numbers in a table; at most 2 pages overall, body text at 11pt in Times New Roman or Calibri.`,
  'doc-proposal': `Write me a project proposal as a Word document.

Project: [Project name]
Background: [Why we are doing this]
Goals: [Measurable goals]
Budget range: [Amount]
Timeline: [Start and end dates]

Structure: cover page → table of contents → background and current state → goals → solution (broken into modules) → implementation schedule (table) → budget breakdown (table) → risks and mitigations → appendix. Clear heading hierarchy, with a shaded header row on every table.`,
  'doc-notice': `Write me a notice as a Word document.

Issuing organization: [Issuing organization]
Subject: [What the notice is about]
Date and location: [Date and location]
Requirements: [Who must attend and what is required]

Format: red letterhead line with the issuing organization + a reference number; body split into clauses numbered 1, 2, 3; issuing organization and date right-aligned at the end; body in serif type (e.g. Georgia), subheadings in bold sans-serif (e.g. Arial), all within one page.`,
  'doc-minutes': `Write me meeting minutes as a Word document.

Meeting: [Meeting name]
Date and location: [Date, location / online]
Attendees: [Attendees]
Discussion: [Topics and key points; paste raw notes here]

Format: title + basic-information table (date, location, chair, minute-taker, attendees, absentees); three second-level headings "Topics and discussion / Decisions / Action items"; action items in a table (item, owner, due date, status); decisions in bold; one to two pages, body text at 11pt in Calibri.`,
  'doc-resume': `Write me a one-page résumé as a Word document.

Name: [Name]
Target role: [e.g. senior front-end engineer]
Contact: [Phone, email, city]
Work experience: [Company, role, dates, what you did]
Education: [School, field of study, degree, dates]
Skills and certificates: [Skills, certificates]

Requirements: large name at the top + target role + contact details on one line; sections for "Work experience / Projects / Education / Skills", each marked by a thin color bar on the left; 2–4 bullets per role, each written as "verb + what you did + quantified result"; strictly one A4 page, narrow margins, no photo.`,
  'doc-contract': `Draft a cooperation agreement for me as a Word document.

Party A: [Party A name]
Party B: [Party B name]
Scope of cooperation: [Services or deliverables]
Amount and payment terms: [Amount, number of installments, payment milestones]
Term: [Start and end dates]

Structure: title → details of both parties → recitals → clauses numbered from "Clause 1" covering: scope of cooperation, rights and obligations of both parties, delivery and acceptance, fees and payment (with a table of payment milestones), confidentiality, intellectual property, liability for breach, dispute resolution, miscellaneous → signature block (Party A and Party B side by side: company stamp, authorized signatory, date). Body in Times New Roman, clause headings in bold. Note at the end: "This template is for reference only; consult a qualified lawyer before signing."`,
  'doc-retro': `Write me a project retrospective report as a Word document.

Project: [Project name]
Period: [Start and end dates]
Goals: [Original goals]
Results: [Actual results and numbers]
Key events along the way: [Key events]

Structure: "1. Goals reviewed" uses a table to compare goals vs actuals (color-code met / not met); "2. How it went" writes the key milestones along a timeline; "3. What went well" and "4. What to improve" have 3–5 items each with the reason spelled out; "5. Improvement actions" is a table (action, owner, due date). Two to three pages, clear heading hierarchy.`,
  'xls-budget': `Make me a monthly budget Excel workbook.

Month: [Month]
Income: [Income sources and amounts]
Expense categories: [e.g. Rent, groceries, transport, entertainment, savings]

Requirements: a "Transactions" sheet (date, category, note, amount, with a data validation dropdown); a "Summary" sheet that uses formulas to total by category, work out the balance and the share of each category; a budget vs actual comparison with conditional formatting marking overspend in red; freeze the top row, set column widths and thousands separators; add a pie chart of the expense breakdown.`,
  'xls-tracker': `Make me a project progress tracking Excel workbook.

Project: [Project name]
Tasks: [Task list, owners, start and end dates]

Requirements: a task sheet (ID, task, owner, start, end, duration formula, status dropdown, percent complete); status coloured by conditional formatting; simple Gantt bars drawn on the right side with conditional formatting; a summary at the top with completion rate and number of overdue tasks (formulas); freeze the header row.`,
  'xls-sales': `Make me a sales statistics Excel workbook.

Products: [Product list]
Date range: [e.g. January to June 2026]
(If there is no real data, generate sensible sample data and label the header row "Sample data".)

Requirements: a "Detail" sheet (date, product, region, quantity, unit price, amount formula); a "Monthly summary" sheet using SUMIFS to total by month and by product; a "Ranking" sheet that ranks products by sales revenue with formulas; conditional formatting data bars; one line chart of the monthly trend.`,
  'xls-timetable': `Make me a class timetable Excel workbook.

For: [e.g. Year 9 class 3 / just me]
Daily schedule: [How many periods per day and the start and end time of each]
Lessons: [Weekday lessons; if none are given, use a typical timetable]

Requirements: a "Timetable" sheet: rows are periods (with times), columns are Monday to Friday, lunch break on its own merged row; conditional formatting automatically gives every subject a different light colour; a "Subject totals" sheet using COUNTIF to count periods per subject per week; print setup as one A4 landscape page; freeze the first row and first column.`,
  'xls-inventory': `Make me an inventory management Excel workbook.

Products: [Product list with spec and unit price]
Safety stock: [Minimum stock level for each product]
(If there is no real data, generate sensible sample data and label the header row "Sample data".)

Requirements: a "Products" sheet (SKU, name, spec, unit price, safety stock); a "Stock movements" sheet (date, SKU dropdown, type dropdown for in and out, quantity, handled by); a "Stock" sheet using SUMIFS to calculate current stock and stock value for each product, with any row below safety stock highlighted red and marked "Reorder"; a summary at the top with product count, total stock value and how many items need reordering.`,
  'xls-okr': `Make me an OKR tracking Excel workbook.

Team / individual: [Team or name]
Period: [e.g. Q1 2027]
Objectives: [1–3 objectives, each with 2–4 key results]

Requirements: an OKR sheet (objective, key result, owner, start value, target value, current value, progress formula =(Current-Start)/(Target-Start), confidence dropdown 1–10, notes); the progress of an objective row is the average of its key result progress; progress shown as conditional formatting data bars, red below 30% and green above 70%; a "Weekly update" sheet logging progress each week; one bar chart of objective progress.`,
  'xls-attendance': `Make me a monthly attendance Excel workbook.

Department: [Department]
Month: [e.g. January 2027]
People: [Employee list]
Working hours: [e.g. 9:00–18:00]
(If there is no real data, generate sensible sample data and label the header row "Sample data".)

Requirements: a "Clock-ins" sheet (date, name, clock-in time, clock-out time); a "Monthly summary" sheet with per-person totals: expected days (NETWORKDAYS), actual attendance, late arrivals, early leaves, absent days, overtime hours; an "Attendance calendar" sheet: rows are people, columns are days 1–31, marked with ✓ for present, L for late, A for absent and H for holiday, coloured by type; weekend columns with a grey background.`,
  'video-promo-vertical': `Make me a vertical product promo short.

Product name: [Product name]
One-line pitch: [Which problem it solves for whom]
Three keywords: [Keyword 1], [Keyword 2], [Keyword 3]
Brand colour: [e.g. warm gold #f5c451]

Frame 720×1280 (9:16), 15 seconds total, in 4 scenes:
1. 0–3s Opening: on a dark background the product name rises quickly from the bottom to the middle of the frame (easing in, with a slight bounce at the end); under the name a thin brand-colour line extends from left to right to 60%; in the top right corner a small [Product name] fades in.
2. 3–7s Selling points: three keywords appear one after another in the centre of the screen, each holding for about 1.1 seconds: the keyword slides in from the right while the previous one slides out to the left and fades; under each keyword sits a small brand-colour dot, and the dot bounces once whenever the keyword changes.
3. 7–12s Screen demo: a rounded rectangle shaped like a phone screen scales from 0.8× to 1× and settles in the centre; inside, flat colour blocks and rounded cards stand in for the product interface, and a progress bar in the interface runs from 0 to 100% in 4 seconds while the number counts up from 0 to 100.
4. 12–15s Ending: the frame dims slightly, the product name and a brand-colour bar close in from both sides, and it settles on a centred logo wordmark plus one small line reading [One-line pitch].
Keep the pace fast and the cuts clean; no text longer than two lines.${COMMON_VIDEO_EN}`,
  'video-intro-title': `Make me a landscape title sequence I can use directly at the start of a video.

Show name: [Show name]
Subtitle: [One line, e.g. weekly interviews with independent developers]
Brand colour: [e.g. cyan blue #59c6ff]

Frame 1280×720 (16:9), 6 seconds total, in 3 scenes:
1. 0–2s: plain dark background; a brand-colour horizontal line sweeps from the left edge of the frame to the right edge (constant speed, with a little trail), and the background brightens slightly where the line passes.
2. 2–4.5s: the show name unfolds into view from the centre in large bold type: first a very thin horizontal stretch, then it expands to its normal proportions within 0.5 seconds; the subtitle fades in 6 frames below the show name, with slightly wide letter spacing.
3. 4.5–6s: the line retracts to the middle of the frame, shortens and disappears; a thin border grows in from the four corners toward the centre, and the frame holds for 0.4 seconds.
Keep it restrained, no flashy effects; it should feel like a professional show.${COMMON_VIDEO_EN}`,
  'video-data-story': `Make me a short data animation that makes one set of numbers clear.

Subject: [e.g. store sales in the first half of 2026]
Main metric name: [e.g. total sales] Main metric value: [e.g. €12.86 million]
Three comparisons: [Name 1] [Value 1], [Name 2] [Value 2], [Name 3] [Value 3]
Accent colour: [e.g. mint green #37d3a0]

Frame 1280×720 (16:9), 12 seconds total, in 3 scenes:
1. 0–4s Main number: the metric name fades in at the centre of the frame, then the value rolls quickly from 0 to the target value (the steps should be even, slowing to a stop at the end); below it a small line reads up [Growth]% year on year; behind it a very faint accent-colour glow breathes slowly.
2. 4–9s Bar chart: three bars grow one after another from left to right (about 0.8 seconds each, fast at first and then slower), and the number above each bar counts up from 0 to its own value at the same time; the bars use the accent colour at different opacities, and the comparison labels appear under the bars in turn.
3. 9–12s Line: the bar chart fades out to 15% opacity, a line is drawn from left to right, and at its end sits an accent-colour dot with the final value; the subject label stays fixed in the top left corner.
Do not use an external chart library, every shape is drawn by hand; set the numbers in a monospaced style so they do not jitter while counting.${COMMON_VIDEO_EN}`,
  'video-explainer': `Make me a short explainer video that gets one concept across in four scenes.

Subject: [e.g. what compound interest is]
Audience: [e.g. young people just starting to save]
Four points: [Point 1], [Point 2], [Point 3], [Point 4]
Style: [e.g. off-white paper texture with an ochre accent]

Frame 1280×720 (16:9), 18 seconds total, in 4 scenes (about 4 seconds each, with an 8-frame horizontal wipe between scenes):
1. Structure of each scene: on the left a diagram drawn in code (rectangles, circles, arrows, a simple line, no images), on the right a large heading plus two lines of explanation; the heading and the explanation fade in line by line and move up 8px.
2. The diagram moves with what is being explained: for example a line extends when the topic is time, a curve rises when the topic is growth; each scene animates only one thing, never every element at once.
3. In scene 1 a small line showing [Audience] appears above the heading first, and from then on it stays in the top left corner of every scene.
4. After the last scene the four points shrink into four small centred lines, hold for 0.6 seconds and end.
Keep the frame clean with plenty of white space, at most 3 visual elements on screen at a time; keep the body text to about 36 characters per line.${COMMON_VIDEO_EN}`,
  'video-feature-tour': `Make me a short feature demo that explains one feature clearly.

Product name: [Product name]
Feature name: [e.g. bulk export]
Three steps: [Step 1], [Step 2], [Step 3]
Accent colour: [e.g. indigo #7c8cff]

Frame 1280×720 (16:9), 20 seconds total, in 4 scenes:
1. 0–3s Opening: the product name drops in from above with a slight bounce, one small line below shows the feature name, and a step counter in the accent colour appears in the top right corner as 1 / 3.
2. 3–15s Three-step demo: 4 seconds per step, the same interface frame stays on screen throughout (rounded rectangle plus top title bar plus sidebar), and only the focus changes:
   - Step 1: the matching button in the sidebar scales up to 1.06 with an accent-colour outline, a mouse-shaped cursor moves over and clicks it (the button shrinks to 0.96 while pressed).
   - Step 2: a checklist appears in the interface and its rows are ticked one by one (0.4 seconds apart), while a counter on the right counts up from 0 to the real number of rows.
   - Step 3: the progress bar at the bottom runs from 0 to 100%, then a rounded confirmation card pops up in the centre with an accent-colour outline, and one line inside reads Exported [File count] files.
   On every step change the counter in the top right becomes 2/3 and 3/3, and the rest of the interface stays still so the whole screen is not redrawn.
3. 15–18s Wrap-up: all UI elements fade out to 25% at the same time, leaving the feature name and a tick icon in the centre; the icon scales up to 1.2 and settles back to 1.
4. 18–20s Hold: one small line appears at the bottom, [One line on how much this feature saves], and the frame holds to the end.
Keep the pace steady, no showing off; after watching, people should know exactly how to click through these three steps.${COMMON_VIDEO_EN}`,
  'video-testimonial': `Make me a short customer testimonial that shows the result as a before and after.

Customer / company: [Customer name]
Before: [e.g. 300 support tickets to sort by hand every week]
After: [e.g. 9 hours saved every week]
One quote: [Customer quote, e.g. no more late nights on spreadsheets]
Accent colour: [e.g. deep green #2f6f5e]

Frame 1280×720 (16:9), 15 seconds total, in 3 scenes:
1. 0–5s Before: on an off-white background a pile of boxes appears on the left (standing in for the backlog of work), and the boxes stack up to 5 layers; on the right the label "Before" appears with a number counting up from 0 to [Before figure], and the number uses the accent colour.
2. 5–11s After: the boxes collapse quickly and disappear (folded into the bottom left corner), and a neat three-row list appears in the same place, each row starting with an accent-colour tick; the label on the right switches to "After", the number drops quickly from [Before figure] to [After figure], and a downward arrow appears with the words saves [Difference].
3. 11–15s Quote: the customer name and the quote fade in at the centre of the frame, one size larger than body text; under the quote an accent-colour rule extends from left to right to 40%, and the frame holds for the last 0.5 seconds.
Break the lines the way English typesetting would, and keep the quote to at most two lines; no headshot or company logo needed.${COMMON_VIDEO_EN}`,
  'video-map-route': `Make me a short route intro, suitable for store directions, deliveries or travel routes.

Subject: [e.g. from the train station to our shop]
Start: [Location A]
End: [Location B]
Via: [Three waypoints, in order]
Accent colour: [e.g. warm orange #ffb347]

Frame 1280×720 (16:9), 12 seconds total, in 3 scenes:
1. 0–3s: a minimal schematic map fills the dark background (a few polylines and rounded rectangles for roads and blocks, no screenshot of a real map), the whole map scales from 0.94 to 1, and an accent-colour dot appears at the start point and pulses twice.
2. 3–9s: an accent-colour route grows from the start point to the end (constant speed, the waypoints light up in order, each waypoint scales to 1.3 and settles back with its name appearing beside it); the road on the map that the route follows brightens slightly.
3. 9–12s: the end point turns into a rounded label reading [End point label], with one small line under the label reading [Subject]; the route fades overall to 40% opacity, and the straight-line distance from start to end counts up from 0 to the real value and settles above the label.
All place names in English, at most 12 characters each; the map uses only lines and colour blocks, no decorative pin or compass icons.${COMMON_VIDEO_EN}`,
  'video-countdown-launch': `Make me a countdown opener for a livestream, a launch event or the start of a class.

Event name: [Event name]
Start time: [e.g. tonight at 8pm]
One line of build-up: [e.g. one thing only tonight]
Accent colour: [e.g. rose #ff4d6d]

Frame 1280×720 (16:9), 10 seconds total, in 3 scenes:
1. 0–2s Build-up: dark background, the event name appears in the middle of the frame by stretching from thin to normal (first compressed horizontally to 20%, then expanded within 0.6 seconds), and one small line below, [One line of build-up], fades in.
2. 2–8s Countdown: the numbers 3, 2 and 1 appear in the centre of the frame one after another, each holding for 2 seconds:
   - each number scales from 1.6 down to 1 with a slight bounce, and on landing the whole background flashes once in the accent colour (peak opacity no higher than 18%, nothing harsh).
   - the previous number moves up and fades out as the next one appears, never two big numbers on screen at the same time.
   - during the countdown [Event name] stays fixed at the top and [Start time] stays fixed at the bottom.
3. 8–10s Ending: all three numbers disappear, one large line of text reading Starting now appears at the centre with a quick 0.4-second move up plus fade-in, the background glow spreads out slowly, and the frame holds.
No explosions or particle effects; the whole piece should feel composed.${COMMON_VIDEO_EN}`,
};
