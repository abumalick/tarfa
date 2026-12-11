// The shell of the script-free pages the build emits beside the app: /terms, /privacy and /about.
import type { Language } from './i18n/language';

// No script: this origin holds every phone's device keys. The policy also refuses what a host
// injects into the HTML it serves (Cloudflare's analytics beacon), as the app's own CSP does.
export const STATIC_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'";

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export type StaticPage = {
  lang: Language;
  title: string;
  description?: string;
  backLabel: string;
  body: string;
};

export function renderStaticPage(page: StaticPage): string {
  const description = page.description ? `\n<meta name="description" content="${escapeHtml(page.description)}">` : '';
  return `<!doctype html>
<html lang="${page.lang}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${STATIC_PAGE_CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(page.title)}</title>${description}
<style>
  :root { color-scheme: light dark; --bg: #ffffff; --text: #1b1b1b; --muted: #5d5d5d; --link: #0b62c4; --code: #f0f0f0; }
  @media (prefers-color-scheme: dark) { :root { --bg: #111111; --text: #e8e8e8; --muted: #a3a3a3; --link: #6cb4ff; --code: #222222; } }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.55 -apple-system, system-ui, sans-serif; }
  main { max-width: 42rem; margin: 0 auto; padding: max(1rem, env(safe-area-inset-top)) 16px 3rem; }
  a { color: var(--link); }
  .back { display: inline-block; padding: 0.6rem 0; min-height: 44px; box-sizing: border-box; }
  h1 { font-size: 1.6rem; margin: 0.5rem 0 0.25rem; }
  h2 { font-size: 1.05rem; margin: 1.6rem 0 0.4rem; }
  h3 { font-size: 1rem; margin: 1rem 0 0.2rem; }
  h3 + p { margin-top: 0; }
  .updated, .note { color: var(--muted); }
  code { background: var(--code); padding: 0.05rem 0.3rem; border-radius: 4px; font-size: 0.9em; }
  ul { padding-left: 1.3rem; }
</style>
</head>
<body>
<main>
<a class="back" href="/">${escapeHtml(page.backLabel)}</a>
${page.body.trim()}
</main>
</body>
</html>
`;
}
