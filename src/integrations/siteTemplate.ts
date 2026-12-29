export interface SiteSection {
  heading: string;
  body: string;
}

export interface SiteSpec {
  companyName: string;
  headline: string;
  subheadline: string;
  sections: SiteSection[];
  cta: string;
  ctaHref?: string;
  theme?: 'dark' | 'light';
  accent?: AccentName;
}

/** Each pair is [on light, on dark]; all clear 4.5:1 against their page and button text. */
const ACCENTS = {
  ocean: ['#1d4ed8', '#8ab4ff'],
  pine: ['#13704a', '#6fd6a3'],
  plum: ['#7a2e8e', '#d9a0ea'],
  ember: ['#a83c0c', '#ff9d6c'],
  rose: ['#b4235a', '#ff93b4'],
} as const;

export type AccentName = keyof typeof ACCENTS;
export const ACCENT_NAMES = Object.keys(ACCENTS) as AccentName[];

/** Without a pick, different companies still get different colours, the same one every rebuild. */
function accentFor(spec: SiteSpec): AccentName {
  if (spec.accent && Object.hasOwn(ACCENTS, spec.accent)) return spec.accent;
  const sum = [...spec.companyName].reduce((total, char) => total + (char.codePointAt(0) ?? 0), 0);
  return ACCENT_NAMES[sum % ACCENT_NAMES.length];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A real, self-contained product page: semantic HTML, hand-written CSS, no
 * scripts, no external requests. Fast on a phone and safe to host anywhere.
 */
export function renderSiteFiles(spec: SiteSpec): { html: string; css: string } {
  const dark = spec.theme !== 'light';
  // ctaHref is model-written: allow web/mail links and relative paths only.
  const target = spec.ctaHref || '#contact';
  const href = escapeHtml(/^(https?:|mailto:|tel:)/i.test(target) || !target.includes(':') ? target : '#contact');
  const sections = spec.sections
    .map(
      (section) =>
        '        <section class="point">\n' +
        '          <h2>' + escapeHtml(section.heading) + '</h2>\n' +
        '          <p>' + escapeHtml(section.body) + '</p>\n' +
        '        </section>',
    )
    .join('\n');

  const html = [
    '<!doctype html>',
    '<html lang="en" data-theme="' + (dark ? 'dark' : 'light') + '">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <title>' + escapeHtml(spec.companyName) + ' — ' + escapeHtml(spec.headline) + '</title>',
    '  <meta name="description" content="' + escapeHtml(spec.subheadline) + '" />',
    '  <meta property="og:title" content="' + escapeHtml(spec.headline) + '" />',
    '  <meta property="og:description" content="' + escapeHtml(spec.subheadline) + '" />',
    '  <link rel="stylesheet" href="styles.css" />',
    '</head>',
    '<body>',
    '  <header class="nav">',
    '    <span class="mark">' + escapeHtml(spec.companyName) + '</span>',
    '    <a class="nav-cta" href="' + href + '">' + escapeHtml(spec.cta) + '</a>',
    '  </header>',
    '  <main>',
    '    <section class="hero">',
    '      <h1>' + escapeHtml(spec.headline) + '</h1>',
    '      <p class="lede">' + escapeHtml(spec.subheadline) + '</p>',
    '      <a class="button" href="' + href + '">' + escapeHtml(spec.cta) + '</a>',
    '    </section>',
    '    <section class="points">',
    sections,
    '    </section>',
    '    <section id="contact" class="contact">',
    '      <h2>' + escapeHtml(spec.cta) + '</h2>',
    '      <p>Reply to our launch post to get in touch.</p>',
    '    </section>',
    '  </main>',
    '  <footer class="foot">',
    '    <span>' + escapeHtml(spec.companyName) + '</span>',
    '    <span>Built by OpenPolsia agents on a laptop.</span>',
    '  </footer>',
    '</body>',
    '</html>',
    '',
  ].join('\n');

  const colour = ACCENTS[accentFor(spec)][dark ? 1 : 0];
  const css = CSS + ':root[data-theme="' + (dark ? 'dark' : 'light') + '"] { --accent: ' + colour + '; }\n';
  return { html, css };
}

const CSS = `:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #131416; --panel: #1c1e22; --line: #2e3137; --text: #f0f1f3;
  --muted: #a9b0ba; --accent-text: #111214;
}
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #ffffff; --panel: #f4f5f7; --line: #e1e4e9; --text: #15171a;
  --muted: #535b66; --accent-text: #ffffff;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font: 1rem/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
  overflow-wrap: break-word;
}
.nav, main, .foot { max-width: 64rem; margin: 0 auto; padding-left: 24px; padding-right: 24px; }
.nav {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  padding-top: 24px; padding-bottom: 24px;
}
.mark { font-weight: 600; font-size: 1.125rem; }
.nav-cta {
  color: var(--text); text-decoration: none; font-size: .875rem; font-weight: 500;
  padding: 8px 16px; border: 1px solid var(--line); border-radius: 8px;
}
.nav-cta:hover { border-color: var(--accent); }
.hero { padding: 80px 0 96px; }
h1 {
  margin: 0 0 24px; max-width: 18ch;
  font-size: clamp(2.25rem, 1.3rem + 4vw, 4rem); font-weight: 600;
  line-height: 1.1; letter-spacing: -0.02em; text-wrap: balance;
}
h2 { font-weight: 600; line-height: 1.3; text-wrap: balance; }
p { text-wrap: pretty; }
.lede { margin: 0 0 40px; max-width: 56ch; font-size: 1.25rem; color: var(--muted); }
.button {
  display: inline-block; padding: 16px 24px; border-radius: 8px;
  background: var(--accent); color: var(--accent-text); font-weight: 600;
  text-decoration: none;
}
.button:hover { filter: brightness(1.08); }
a:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
.points { border-top: 1px solid var(--line); }
.point {
  display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 8px 48px;
  padding: 48px 0; border-bottom: 1px solid var(--line);
}
.point h2 { margin: 0; font-size: 1.5rem; }
.point p { margin: 0; max-width: 62ch; color: var(--muted); font-size: 1.0625rem; }
.contact { margin: 96px 0; padding: 48px; background: var(--panel); border-radius: 16px; }
.contact h2 { margin: 0 0 8px; font-size: 1.5rem; }
.contact p { margin: 0; color: var(--muted); }
.foot {
  display: flex; justify-content: space-between; gap: 8px 16px; flex-wrap: wrap;
  padding-top: 24px; padding-bottom: 40px; color: var(--muted); font-size: .875rem;
}
@media (max-width: 640px) {
  .hero { padding: 40px 0 56px; }
  .point { grid-template-columns: minmax(0, 1fr); padding: 32px 0; }
  .contact { margin: 56px 0; padding: 32px 24px; }
}
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
`;
