// Renders the app icon, tray icons and taskbar unread badges from SVG.
// Run with `npm run icons`; the PNGs are committed so builds don't need this.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// An original speech-bubble mark: teal-to-indigo gradient, three dots.
const bubble = ({ dots = true } = {}) => `
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#14b8a6"/>
      <stop offset="1" stop-color="#4f46e5"/>
    </linearGradient>
  </defs>
  <path d="M120 56 H392 A88 88 0 0 1 480 144 V312 A88 88 0 0 1 392 400 H240 L136 476 V400 H120
           A88 88 0 0 1 32 312 V144 A88 88 0 0 1 120 56 Z" fill="url(#g)"/>
  ${dots ? `
  <circle cx="156" cy="228" r="34" fill="#fff"/>
  <circle cx="256" cy="228" r="34" fill="#fff"/>
  <circle cx="356" cy="228" r="34" fill="#fff"/>` : ''}`;

const svg = (body, viewBox = '0 0 512 512') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${body}</svg>`;

const unreadDot = `<circle cx="420" cy="100" r="92" fill="#e11d48" stroke="#fff" stroke-width="28"/>`;

const badge = (text) => {
  const size = text.length > 1 ? 15 : 20;
  return svg(`
    <circle cx="16" cy="16" r="15" fill="#e11d48"/>
    <text x="16" y="16" dy="0.36em" text-anchor="middle" font-family="DejaVu Sans" font-weight="bold"
          font-size="${size}" fill="#fff">${text}</text>`, '0 0 32 32');
};

function render(svgText, size, outPath) {
  const png = new Resvg(svgText, {
    fitTo: { mode: 'width', value: size },
    font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' },
  }).render().asPng();
  const file = join(root, outPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, png);
  console.log(`${outPath} (${size}px)`);
}

render(svg(bubble()), 512, 'build/icon.png'); // electron-builder turns this into the .ico
render(svg(bubble()), 256, 'assets/icon.png'); // window and notification icon

// Tray: 16px at 100% scaling, @2x for 200%. Dots vanish at 16px, so drop them.
render(svg(bubble({ dots: false })), 16, 'assets/tray.png');
render(svg(bubble()), 32, 'assets/tray@2x.png');
render(svg(bubble({ dots: false }) + unreadDot), 16, 'assets/tray-unread.png');
render(svg(bubble() + unreadDot), 32, 'assets/tray-unread@2x.png');

// Taskbar overlay badges (Windows shows these at 16px, 32px on high-DPI).
for (const label of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '9+']) {
  const name = label === '9+' ? '9plus' : label;
  render(badge(label), 16, `assets/badges/badge-${name}.png`);
  render(badge(label), 32, `assets/badges/badge-${name}@2x.png`);
}
