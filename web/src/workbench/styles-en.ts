import type { StyleId } from './styles.js';

// 英文设计规范（对应 styles.ts 里每个风格的 spec）：字体换成英文系统栈，
// 中文排版口径换成英文排版口径（行高 1.6 / 每行 60–75 字符），其余色板与规则原样。
const SANS_EN = `"Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
const SERIF_EN = `"Iowan Old Style", "Source Serif Pro", Georgia, serif`;

export const STYLE_SPECS_EN: Record<StyleId, string> = {
  'warm-editorial': `Style: warm editorial. Like a carefully typeset magazine spread, with a handmade feel; never cold, never a tech-company template. Keywords: unhurried, sincere, tactile.
Palette (CSS variables): --bg #f4f3ee (cream paper); --bg-2 #eeede6; --ink #191817; --ink-2 #5a554e; --muted #8a847a; --accent #c96442 (terracotta red); --accent-soft #e89268; --line #d8d3c8; inverted blocks use #191817.
Rules: only one accent colour per screen; body copy never uses the accent colour.
Type: headings in serif ${SERIF_EN}, weight 500, letter-spacing -1.5%; body in ${SANS_EN}, line-height 1.6, 60–75 characters per line; eyebrows (the category label above a small heading) use small type with +2% letter-spacing. Type scale 13/15/17/21/26/32/40/50/62. Headings use text-wrap: balance.
Components: primary button solid terracotta red, 8px radius; secondary button 1px outline; cards on --bg-2, no shadow, 1px --line border; images and illustrations 12px radius, using organic CSS-drawn shapes (circles, arcs, layered paper scraps).
Layout: max width 1120px, generous whitespace (120px above and below each section), asymmetric presentation (7 columns of text + 5 columns of whitespace), with an occasional dark inverted block for rhythm.
Motion: on scroll elements move up slightly and fade in (16px, 500ms), no bouncing.
Don't: gradient backgrounds, glassmorphism, neon colours, screens full of card grids.`,
  'swiss-minimal': `Style: Swiss graphic design × modern SaaS. Restrained, precise, every pixel has a reason. Keywords: exact, quick, quiet confidence.
Palette: --bg #ffffff; --bg-2 #fafafa; --surface #f4f4f5; --ink #0f0f14; --muted #6b6b76; --dim #a0a0ab; --line #e4e4e7; --accent #5e6ad2 (used only on the primary button, link underlines, focus rings). Dark blocks #0f0f14 / #1a1a20.
Rules: the accent colour goes only to primary actions, never to backgrounds.
Type: everything in ${SANS_EN}, weights 400/500/600, large headings with letter-spacing -0.5% to -2%; data and code in "JetBrains Mono", "SF Mono", Consolas, monospace. Type scale 11/13/14/16/18/22/28/36/48/64. No serif, no italics; emphasis uses weight 600.
Components: buttons 36px tall, 6px radius; cards with a 1px --line border, 8px radius, almost no shadow; product UI mockups built in HTML/CSS (sidebar, list, board), fine lines, greyscale, accent used as a single touch.
Layout: 12-column grid, max width 1200px, strict alignment; hero headline left-aligned with one large product UI image below it; feature area in a 2×3 grid, each cell a line icon + heading + two lines of copy.
Motion: micro-motions within 200ms; inside the UI mockup one cursor or list row may move slowly.
Don't: gradients, illustrated people, rounded cartoon style, more than one accent colour.`,
  'cinematic-dark': `Style: cinematic poster dark. The page is a poster: huge type, movement, the image is the star. Keywords: atmosphere, premium, kinetic.
Palette: --bg #000000; --bg-2 #0a0a0a; --surface #141414; --ink #f5f5f5; --muted #a8a8a8; --dim #6a6a6a; --line #2a2a2a; --accent #ff2d8e (magenta); --accent-2 #00e5ff (electric cyan); gradient linear-gradient(135deg,#ff2d8e,#a855f7 50%,#00e5ff).
Rules: gradients are allowed and expected, but only one large gradient per screen.
Type: display headings in ${SANS_EN} weight 500, letter-spacing -3%, large sizes (96–140px on desktop, 48–64px on mobile); body copy 16–18px; timecodes, parameters and annotations in "JetBrains Mono", "SF Mono", Consolas, monospace, small and uppercase. Type scale 14/16/18/24/40/64/96/140.
Components: primary button white background with black text, pill shape; secondary button an outlined pill; media cards 16:9, 4px radius, scaling to 1.03 on hover; use Canvas or CSS for a slowly flowing gradient light blob or grain as the hero image.
Layout: full-screen hero (100vh) with the heading pressed onto the image; then a horizontally scrolling work strip, alternating left/right image-and-text blocks, oversized numbers.
Motion: the hero light blob keeps changing slowly; the heading slides up line by line; everything respects prefers-reduced-motion.
Don't: light backgrounds, small headings, rounded cute icons, dense data tables.`,
  'neon-brutalist': `Style: neon brutalist. Hard edges, thick black rules, deliberately clashing typefaces, oversized numbers, and one saturated colour carrying everything. Keywords: decisive, opinionated, unapologetic.
Palette: --bg #ffffff; --ink #000000; --inverse-bg #000000; --inverse-ink #ffffff; --accent #ff6600. Only one accent colour plus a black-and-white pair.
Type: display headings in ${SANS_EN} weight 800, letter-spacing -2%, 120–168px on desktop; pull quotes in serif ${SERIF_EN} italic; dates and numbers oversized, wide letter-spacing, tabular figures. Type scale 13/16/20/28/44/68/108/168. The violent clash of serif and sans-serif is the style itself.
Components: 2–3px solid pure-black dividers and borders, square corners (0 radius); buttons black background with white text, turning orange on hover; cards are blocks with a thick border, on hover the whole card shifts 4px and a hard black shadow appears (box-shadow: 6px 6px 0 #000); tags are small orange blocks with black text.
Layout: newspaper-style multi-column grid, headlines can span columns and can be cut by rules; the hero uses one giant word plus one orange colour block; lists use 01/02/03 numbering.
Motion: almost no easing, use hard cuts (steps) or an instant colour change.
Don't: gradients, blurry shadows, rounded corners, soft palettes, glass effects.`,
  'terminal-core': `Style: terminal aesthetic, but not ascetic, like a command line that learned design. Keywords: technical, kinetic, opinionated.
Palette: --bg #0b0d14; --bg-2 #11141d; --surface #161a25; --surface-2 #1e2331; --ink #f1f1f4; --muted #9aa1b3; --dim #5f6580; --line #232838; --accent #16d5e6 (cyan, primary actions); --warm #ff7a59 (coral, alerts/status); --ok #5ee78a; --bad #ff4d6d.
Rules: cyan for actions, coral for state changes, and the two never appear on the same element.
Type: UI text in ${SANS_EN}; code, numbers, keyboard shortcuts and tag values all in "JetBrains Mono", "SF Mono", Consolas, monospace with tabular figures. Type scale 11/12/13/15/17/20/26/34/44/56.
Components: the hero holds a realistic terminal window (three-dot title bar, prompt, a command typing out letter by letter with coloured output, a blinking cursor); buttons 6px radius, primary button cyan with dark text; keyboard shortcuts get a <kbd>-style chip; code blocks have line numbers and syntax colours.
Layout: dark across the whole site, max width 1180px; feature sections have copy on the left and a code or terminal mockup on the right; at the bottom a "copy the install command" command bar that copies on click and confirms it.
Motion: typewriter effect, blinking cursor, rows appearing line by line, quick rhythm (60–120ms per line).
Don't: light backgrounds, serif fonts, cartoon illustrations, large gradient areas.`,
  'data-dense': `Style: data is the star, but the frame is warm and faintly playful, like a monitoring dashboard that hired a designer. Keywords: pragmatic, energetic, slightly mischievous.
Palette: --bg #ffffff; --bg-2 #f3f4ef; --surface #eeefe9; --ink #000000; --muted #5f5e5b; --line #d0d1c9; --accent #1d4aff (cobalt blue, actions); --warn #f9bd2b; --ok #29dbbb; --bad #db3707. Chart category colours in order: #1d4aff #f9bd2b #29dbbb #db3707 #621da6 #ff9d3a #36a2eb.
Type: ${SANS_EN}, headings weight 700, letter-spacing -1.5%; all metric numbers in "JetBrains Mono", "SF Mono", Consolas, monospace with tabular figures. Type scale 11/12/13/14/16/18/22/28/36/48.
Components: metric card = small label + big number + change arrow + sparkline; all charts hand-drawn SVG (line, bar, donut, heatmap cells), hover shows a crosshair and a value tooltip; table rows 36px tall, sortable, with very light zebra striping; the filter bar uses segmented buttons.
Layout: narrow navigation on the left + time-range switch at the top; content area on a 12-column grid, 16px gaps between cards, high information density but strictly aligned.
Motion: numbers roll when they change; charts draw their lines in on load (stroke-dashoffset), 300ms.
Don't: big-whitespace marketing style, gradient backgrounds, decorative illustrations.`,
  'warm-glass': `Style: warm frosted glass. Editorial serif + soft translucent panels on a cream base, like a fine paper notebook. Keywords: calm, considered, independent boutique feel.
Palette: --bg #faf8f2; the background gets two warm glows radial-gradient(at 30% 0%, #fff4e0, transparent 50%), radial-gradient(at 80% 20%, #f4e4d4, transparent 60%); --surface rgba(255,251,244,.7); --ink #1a1814; --muted #6a5f52; --line rgba(26,24,20,.08); --accent #b45837; --accent-soft #e4b894.
Type: headings in serif ${SERIF_EN} weight 400–500; body in ${SANS_EN} 16–17px, line-height 1.75. Weights stay light overall, never above 600. Type scale 13/15/17/20/26/36/52.
Components: panels with backdrop-filter: blur(16px), a 1px --line border, 18px radius, a soft large shadow; buttons 10px radius, primary button in terracotta; CSS-drawn "paper" layers and a handwritten-feel underline for emphasis.
Layout: a narrow reading column (max 720px) plus occasional full-width blocks; lots of whitespace; timelines, pull quotes and card lists all need room to breathe.
Motion: slow (600ms) and soft fades; panels lift gently on hover.
Don't: pure black, neon colours, hard borders, high-saturation gradients.`,
  'soft-glass': `Style: glassmorphism × soft futurism. Layered translucency, blurred backgrounds, pastel radial gradients, like holding a 2035 tech product. Keywords: premium consumer product, optimistic, tactile.
Palette: --bg #fafaff; the background is fixed with three gradients radial-gradient(at 20% 0%, #ffe0f0, transparent 50%), radial-gradient(at 80% 30%, #d4e4ff, transparent 50%), radial-gradient(at 50% 100%, #e0d4ff, transparent 50%); --surface rgba(255,255,255,.6); --surface-strong rgba(255,255,255,.85); --ink #0f0f14; --muted #5a5a68; --line rgba(255,255,255,.5); --accent #8b5cf6; --accent-soft #c4b5fd.
Type: ${SANS_EN}, headings weight 500, body 16px. Type scale 13/15/17/20/26/36/52/72.
Components: every panel has backdrop-filter: blur(20px) saturate(160%), a 1px translucent white border, an inner highlight inset 0 1px 0 rgba(255,255,255,.6), 16–24px radius; the top navigation is a floating pill; the primary button is purple with an inner highlight; the hero holds a CSS-built phone app UI, floating with a soft shadow.
Layout: max width 1200px, the gradient background stays fixed and content scrolls over it; radii are generous throughout (12–24px).
Motion: panels parallax slightly; the highlight moves on hover.
Don't: pure black backgrounds, hard borders, square corners, overly saturated colours.`,
  'playful-color': `Style: playful colour. Several colours coexisting is the identity itself; rounded corners, illustrated touches, friendly copy. Keywords: welcoming, expressive, generous.
Palette: --bg #ffffff; --bg-2 #fafafa; --ink #0f0f14; --muted #6e6e78; --line #e5e5ea; five equally ranked brand colours: green #0acf83, orange #f24e1e, purple #a259ff, coral #ff7262, blue #1abcfe. Each section picks one as its lead colour, rotating across the site.
Type: headings ${SANS_EN} weight 700, letter-spacing -1.5%; body 16px. Type scale 13/15/17/20/24/32/44/64/88.
Components: colourful cards with big radii (16–28px); pill buttons; CSS/SVG geometric stickers (circles, semicircles, stars, wavy lines) scattered around headings and drifting slowly; tags are small pills with a light background and same-hue darker text.
Layout: hero with a big headline plus a cluster of colourful geometric collage; then full-width blocks rotating through different lead colours; a 3-column card grid, 1 column on mobile.
Motion: stickers drift and rotate slowly; buttons scale slightly to 1.04 on hover; a little spring (cubic-bezier(.34,1.56,.64,1)), but with small amplitude.
Don't: all-black backgrounds, a single cool colour, dense small text, serious corporate tone.`,
  'trust-paper': `Style: build trust through editorial restraint. The page is paper, not plastic. Keywords: credible, careful, modern, unhurried.
Palette: --bg #f6f5f2 (warm canvas); --bg-2 #ebe8e0; --bg-3 #ded9ca; --surface #ffffff; --ink #2a2924; --ink-2 #5a5548; --muted #8a8478; --line #ded9ca; --accent #5266eb (indigo, the only saturated colour, only for primary buttons and links); --ok #2f7d57; --bad #b54a3a.
Type: headings in serif ${SERIF_EN} weight 400, letter-spacing -1%; body and UI in ${SANS_EN} weights 400/500, line-height 1.6; amounts and table numbers always tabular figures (font-variant-numeric: tabular-nums). Type scale 13/14/16/18/22/28/36/48/72.
Components: white cards + a 1px --line border, 12px radius, a very light shadow; data tables clean with right-aligned numbers; primary button solid indigo, 8px radius; build a polished account or statement UI mockup in HTML as the hero image.
Layout: max width 1160px, hero with copy on the left and image on the right; sections divided by hairline rules; medium information density, typeset like an annual report.
Motion: restrained, only fades and rolling numbers.
Don't: fancy gradients, cartoon illustrations, multiple accent colours, exaggerated motion.`,
};
