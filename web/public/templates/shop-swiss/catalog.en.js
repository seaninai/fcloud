const items = [
  { id: 'lamp', name: 'Folding Desk Lamp', category: 'lighting', price: 89, description: 'Matte metal shade with a tilting head. The light falls on the desk, which suits evening reading and handwriting.', specs: [['Mist white', 0], ['Charcoal', 0]] },
  { id: 'tray', name: 'Stacking Tray', category: 'storage', price: 29, description: 'Two shallow trays you can use apart or stack together. Keep keys, clips and loose odds and ends within reach.', specs: [['Standard, two tiers', 0], ['Wide, two tiers', 6]] },
  { id: 'book', name: 'Grid Notebook', category: 'stationery', price: 14, description: 'A stiff board cover with light grey grid pages. Good for notes, and for sketching out a page of ideas.', specs: [['A5 · 96 pages', 0], ['B5 · 128 pages', 5]] },
  { id: 'stand', name: 'Prism Pen Pot', category: 'storage', price: 22, description: 'A hexagonal body on a wide base. Holds a few everyday pens upright and stays steady when you reach for one.', specs: [['Silver grey', 0], ['Carbon black', 0]] },
  { id: 'folder', name: 'Upright File Box', category: 'storage', price: 34, description: 'The low opening leaves labels and spines on show. Tidy away loose paper and win back a stretch of desk.', specs: [['Single', 0], ['Double', 10]] },
  { id: 'pad', name: 'Dated Note Pad', category: 'stationery', price: 12, description: 'Every sheet leaves room for a date and three to-dos. Glue-bound so sheets tear off one at a time, handy for the day\u2019s thoughts.', specs: [['50 sheets', 0], ['100 sheets', 6]] }
];

const silhouettes = {
  lamp: `
    <path d="M37 194c12-12 57-18 91-14l71 8-30 20H39Z" fill="#c6c7ca"/>
    <path d="M53 182l102-17 58 16-102 21Z" fill="#d7d9da"/><path d="m53 182 58 20v8l-58-20Z" fill="#868990"/><path d="m111 202 102-21v8l-102 21Z" fill="#acaeb3"/>
    <path d="m117 183 32-87m0 0 46-38" fill="none" stroke="#1d2027" stroke-width="10" stroke-linecap="round"/>
    <path d="m119 176 30-80 46-38" fill="none" stroke="#626773" stroke-width="2"/><circle cx="149" cy="96" r="7" fill="#d6d7da" stroke="#363941" stroke-width="3"/>
    <path d="M190 48c4-8 12-10 18-6l42 35-33 26-30-47c-2-3-1-6 3-8Z" fill="#ebebeb" stroke="#b6b7ba" stroke-width="1.5"/>
    <ellipse cx="233" cy="90" rx="22" ry="7" transform="rotate(-36 233 90)" fill="#a9a9ad"/>
    <ellipse cx="234" cy="89" rx="16" ry="4" transform="rotate(-36 234 89)" fill="#f3f1e9"/>
    <circle cx="146" cy="187" r="3" fill="#4d5059"/>`,
  tray: `
    <path d="m46 175 122 39 106-45-114-42Z" fill="#cacbcd"/>
    <path d="m52 135 118 36 96-40v36l-96 42-118-40Z" fill="#8f9498"/>
    <path d="m170 171 96-40v36l-96 42Z" fill="#6a6d72"/>
    <path d="m56 136 101-42 107 37-94 40Z" fill="#dbdcdb"/>
    <path d="m60 105 107 36 97-40v32l-97 42-107-38Z" fill="#a9abad"/>
    <path d="m167 141 97-40v32l-97 42Z" fill="#878a8e"/>
    <path d="m60 105 95-38 109 34-97 40Z" fill="#e1e1dc"/>
    <path d="m75 105 80-31 94 27-82 33Z" fill="#babdbb"/>
    <path d="m75 105 80-31 94 27-5 2-89-25-75 29Z" fill="#969b9a"/>`,
  book: `
    <path d="m60 142 122 59 87-48-111-57Z" fill="#c6c7ca"/>
    <path d="m62 140 126 60 74-46v-13l-126-57Z" fill="#3c3e44"/>
    <path d="m65 131 125 60 72-44v-11l-126-57Z" fill="#e1dfd7"/>
    <path d="M65 131l125 60v-9L65 123Z" fill="#c5c3bb"/>
    <path d="m65 123 75-45 122 58-73 46Z" fill="#767e87" stroke="#656d75"/>
    <path d="m73 119 121 57M83 112l121 57m-110-64 121 57m-110-64 120 57m-109-64 121 56m-109-64 121 58" stroke="#a9b0b7" fill="none" opacity=".58"/>
    <path d="m90 135 74-46m-55 55 74-46m-56 55 74-46m-54 57 74-47m-54 57 74-47" stroke="#a9b0b7" fill="none" opacity=".45"/>
    <path d="m91 119 30-18 43 20-30 18Z" fill="#e3e3df"/><path d="m120 111 27 12m-32-9 24 11" stroke="#595e67" fill="none"/>`,
  stand: `
    <path d="m96 186 78 22 75-29-80-21Z" fill="#c6c7cb"/>
    <path d="m99 98 67 19 63-24-9 87-55 23-58-22Z" fill="#9397a0"/><path d="m166 117 63-24-9 87-55 23Z" fill="#5c626d"/>
    <path d="m99 98 14-14 54-19 53 13 9 15-63 25Z" fill="#d0d2d7"/>
    <path d="m110 96 10-7 47-16 46 10 5 8-52 20Z" fill="#343a44"/>
    <path d="m144 100-9-67 3-11 5 10 10 71m11 1 4-77h8l-5 75m13-3 15-54 5-7 2 10-12 48" stroke="#999ead" stroke-width="4" fill="none" stroke-linecap="round"/>
    <path d="m166 117-1 86" stroke="#b7bac2" stroke-width="1"/>`,
  folder: `
    <path d="m64 176 132 36 80-32-125-44Z" fill="#caccce"/>
    <path d="m77 89 92-31 83 21-4 90-98 31-73-28Z" fill="#c5c8cb"/>
    <path d="m77 89 73 30v81l-73-28Z" fill="#aaadb0"/>
    <path d="m150 119 102-40-4 90-98 31Z" fill="#8b9098"/>
    <path d="m86 88 85-24 64 16-86 31Z" fill="#5c626a"/>
    <path d="m102 89 2-38 66-22 46 16-4 38-64 23Z" fill="#dfdfde"/>
    <path d="m117 92 3-43 65-19 47 17-5 32-71 27Z" fill="#f0efea"/>
    <path d="m137 104 3-31 48-15 37 10v12l-69 27Z" fill="#babcbf"/>
    <path d="m165 146 54-18v15l-54 18Z" fill="#c2c6cb"/><path d="m174 151 37-13" stroke="#666b75" stroke-width="1.5"/>`,
  pad: `
    <path d="m60 138 110 64 101-42-125-69Z" fill="#c9c9cc"/>
    <path d="m66 132 105 60 96-41v11l-96 41-105-60Z" fill="#b9bac0"/>
    <path d="m66 132 105 60 96-41-100-61Z" fill="#f5f2e8"/>
    <path d="m66 132 101-42 23 14-100 42Z" fill="#6e747f"/>
    <path d="m115 148 83-35m-67 45 83-35m-67 44 83-34m-67 44 84-35" stroke="#baa99f" stroke-width="1.8" opacity=".8"/>
    <circle cx="125" cy="144" r="2" fill="#707881"/><circle cx="141" cy="153" r="2" fill="#707881"/><circle cx="157" cy="162" r="2" fill="#707881"/>`
};

function productArt(id) {
  return `<svg viewBox="0 0 320 240" aria-hidden="true" focusable="false">${silhouettes[id]}</svg>`;
}

document.getElementById('hero-art').innerHTML = `
  <svg viewBox="0 0 650 380" aria-hidden="true" focusable="false">
    <path d="M0 257 650 155v225H0Z" fill="#e7e7e9"/>
    <path d="M0 300 650 195m-523 185 523-99M283 380l17-115m214 115 24-149" stroke="#d6d7da" fill="none"/>
    <path d="M76 232V99l256-40 96 73-261 47v138Z" fill="#f7f7f8"/>
    <path d="M167 179 428 132v144l-261 41Z" fill="#dcdce1"/><path d="M76 99l256-40 96 73-261 47Z" fill="#fff"/>
    <g transform="translate(220 -15) scale(1.33)">${silhouettes.lamp}</g>
    <g transform="translate(380 126) scale(.86)">${silhouettes.tray}</g>
    <g transform="translate(33 151) scale(.84)">${silhouettes.book}</g>
  </svg>`;
