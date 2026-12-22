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
    '      <p class="eyebrow">' + escapeHtml(spec.companyName) + '</p>',
    '      <h1>' + escapeHtml(spec.headline) + '</h1>',
    '      <p class="lede">' + escapeHtml(spec.subheadline) + '</p>',
    '      <a class="button" href="' + href + '">' + escapeHtml(spec.cta) + '</a>',
    '    </section>',
    '    <section class="points">',
    sections,
    '    </section>',
    '    <section id="contact" class="contact">',
    '      <h2>' + escapeHtml(spec.cta) + '</h2>',
    '      <p>Reply to our launch post, or write to the team with the contact address on the launch announcement. ' +
      'This page is self-contained and makes no third-party requests.</p>',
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

  const css = CSS.replace('__THEME__', dark ? 'dark' : 'light');
  return { html, css };
}

const CSS = `:root[data-theme="dark"] {
  --bg: #080b10; --panel: #0f151d; --line: #1d2733; --text: #eaf0f7;
  --muted: #97a6b8; --accent: #6ea8ff; --accent-text: #04101f;
}
:root[data-theme="light"] {
  --bg: #f6f8fb; --panel: #ffffff; --line: #dde4ee; --text: #101821;
  --muted: #52627a; --accent: #1f6bff; --accent-text: #ffffff;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font: 16px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.nav {
  display: flex; align-items: center; justify-content: space-between;
  max-width: 1040px; margin: 0 auto; padding: 22px 24px;
}
.mark { font-weight: 700; letter-spacing: -0.02em; }
.nav-cta { color: var(--muted); text-decoration: none; font-size: 14px; }
.nav-cta:hover { color: var(--text); }
main { max-width: 1040px; margin: 0 auto; padding: 0 24px; }
.hero { padding: 72px 0 56px; max-width: 780px; }
.eyebrow {
  margin: 0 0 14px; color: var(--accent); font-size: 12px; font-weight: 700;
  letter-spacing: .14em; text-transform: uppercase;
}
h1 { margin: 0 0 18px; font-size: clamp(34px, 6vw, 58px); line-height: 1.05; letter-spacing: -0.035em; }
.lede { margin: 0 0 28px; font-size: clamp(17px, 2.2vw, 21px); color: var(--muted); max-width: 620px; }
.button {
  display: inline-block; padding: 13px 22px; border-radius: 10px;
  background: var(--accent); color: var(--accent-text); font-weight: 650;
  text-decoration: none; border: 1px solid transparent;
}
.button:hover { filter: brightness(1.08); }
.points {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 16px; padding: 12px 0 56px;
}
.point { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 20px; }
.point h2 { margin: 0 0 8px; font-size: 16px; letter-spacing: -0.01em; }
.point p { margin: 0; color: var(--muted); font-size: 14.5px; }
.contact {
  border-top: 1px solid var(--line); padding: 44px 0 64px; max-width: 720px;
}
.contact h2 { margin: 0 0 10px; font-size: 24px; letter-spacing: -0.02em; }
.contact p { margin: 0; color: var(--muted); }
.foot {
  display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  max-width: 1040px; margin: 0 auto; padding: 22px 24px 40px;
  border-top: 1px solid var(--line); color: var(--muted); font-size: 13px;
}
@media (max-width: 600px) { .hero { padding: 48px 0 40px; } }
`;
