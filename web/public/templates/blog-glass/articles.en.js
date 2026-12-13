const articles = [
  {
    slug: 'quiet-tool',
    title: 'A small tool that will not nag me',
    date: '2026-11-18',
    minutes: 3,
    tag: 'Product notes',
    summary: 'A design exercise in offline notepads, starting with the first reminder I deleted.',
    sections: [
      {
        id: 'open',
        title: 'All it needs to open is a sheet of paper',
        content: `<p>Last month I started building a notepad. The things I wanted to write down were tiny: remembering to bring a book as I left the door, or catching a name on a phone call. My first sketch had categories, dates and three buttons. It sat on my desk for two days, and every time something came up I still reached for a sheet of paper.</p>
        <p>The new sketch has one input field. It opens on what I typed last time, cursor at the end. Tidy it up later — first keep whatever just crossed your mind.</p>
        <blockquote>A tool should first catch what's in your hands. Making you better comes after.</blockquote>`,
      },
      {
        id: 'save',
        title: 'Let the browser handle saving',
        content: `<p>I let the browser save after every keystroke. Reload the page and the text comes back, with no confirmation dialog. The prototype has only this much logic:</p>
        <pre><code>const readingNoteKey = 'reading-note';
note.value = localStorage.getItem(readingNoteKey) ?? '';
note.addEventListener('input', () =&gt; {
  localStorage.setItem(readingNoteKey, note.value);
});</code></pre>
        <p>For now the prototype only looks after one device. You can copy the text out before leaving the browser, and that clear little exit is more useful than discussing sync first.</p>`,
      },
      {
        id: 'trial',
        title: 'A week with it in my pocket',
        content: `<p>This week I noted the measurements of a door lock, which stall at the market had the good oranges, and three essay titles that came to me at midnight. Twice I never opened the notepad, because I'd already found a scrap of paper that would do. I'm fine with that result. The moments a tool can help with are often very short.</p>`,
      },
    ],
  },
  {
    slug: 'market-walk',
    title: 'Collecting letters at the market on a rainy day',
    date: '2026-10-24',
    minutes: 3,
    tag: 'Street notes',
    summary: 'Why a "Fresh" painted in red paint is easier to remember than the new sign above the door.',
    sections: [
      {
        id: 'rain',
        title: 'An old board under the awning',
        content: `<p>It rained on Saturday, so I went in through the east gate of the market. Three white plastic boards hung above the fish stall, their prices repainted several times. The one at the end was old, with an earlier "Fresh" still in the corner, and the long diagonal stroke had bent with the board's curling edge.</p>
        <blockquote>A handwritten word carries the direction of the body that wrote it.</blockquote>`,
      },
      {
        id: 'trace',
        title: 'You only see it when you draw',
        content: `<p>Back home I didn't trace the photo. I drew the parts I remembered first, then opened the photo to check what I'd missed. The diagonal was right, but the horizontal stroke on the right was much shorter than I'd pictured. It turned out I remembered the whole board tilting, and my eyes had tilted the letter along with it.</p>
        <pre><code>East gate of the market / old board at the fish stall
Material: white plastic board, red paint
Remembered: the crooked stroke in "Fresh"</code></pre>`,
      },
      {
        id: 'walk',
        title: 'A different way in next week',
        content: `<p>I want to come in from the west gate along the river, past the row of shops selling tofu and pickles. One letter each time, walking slowly. Maybe then I'll remember how the people under the signs talk.</p>`,
      },
    ],
  },
  {
    slug: 'revisit-notes',
    title: 'Leaving a way back into your reading notes',
    date: '2026-08-03',
    minutes: 3,
    tag: 'Reading notes',
    summary: 'An attempt to copy one passage less and write one more line about why I would come back to it.',
    sections: [
      {
        id: 'shelf',
        title: 'The excerpts I never opened again',
        content: `<p>While moving a bookcase I found a notebook from last year, filled with excerpts. Every line had seemed exactly right at the time, but months later I could barely remember what had been bothering me before I copied them. In my next notebook I left one line per entry that could lead me back.</p>
        <blockquote>The best thing to find next time you open this page is a question.</blockquote>`,
      },
      {
        id: 'question',
        title: 'Write down why you would open it again',
        content: `<p>I sort old notes with two questions. The first line only records where the page is; the second has to sound like a question to someone I know. Re-reading a short piece about a neighbourhood, for example, I wrote:</p>
        <pre><code>Page 42 / the lane that takes twenty minutes to walk
Why open it again: I want to draw a map for a
community event — how do I make the first corner
stick for someone who has never been here?</code></pre>`,
      },
      {
        id: 'return',
        title: 'The way back needs a time',
        content: `<p>I picked the last Sunday of each month to open old pages, and only the questions I'd left there. Some already have answers, so I cross them out. Some only make sense after enough time has passed. When I re-read, I write the new thought in the margin, so the two readings sit side by side.</p>`,
      },
    ],
  },
  {
    slug: 'map-fold',
    title: 'Folding a map down to palm size',
    date: '2025-12-09',
    minutes: 3,
    tag: 'Design essay',
    summary: 'Drawing a map for a community walk, and ending up cutting most of the street.',
    sections: [
      {
        id: 'route',
        title: 'A map for someone coming for the first time',
        content: `<p>Before the winter solstice, a community walk asked me for a palm-sized route map. My first version showed every road near the venue. On the test walk, someone asked me whether to turn left or right out of the subway. The map couldn't answer the very first problem they ran into.</p>
        <blockquote>This map only has to walk one person through one short stretch.</blockquote>`,
      },
      {
        id: 'corners',
        title: 'Draw four things you can recognise from the ground',
        content: `<p>I removed the lanes that weren't on the route, enlarged the subway exit, the old water tower and the fruit shop, and drew the two steps at the finish. Someone who doesn't know the street names can simply look up for the signs and walk the whole way.</p>
        <pre><code>Start: east from the north subway exit
Turn: left after the old water tower
Continue: straight along the lane beside the fruit shop
Finish: the activity room with two steps at the door</code></pre>`,
      },
      {
        id: 'fold',
        title: 'Once it is folded, try it again',
        content: `<p>Folding the paper the way I'd planned, "go east" landed right in the crease. We moved the drawing and printed the first step on the side you see the moment you hold it. The route didn't change a single line, but the paper became far easier to use.</p>`,
      },
    ],
  },
];
