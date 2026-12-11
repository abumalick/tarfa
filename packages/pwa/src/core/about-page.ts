// The "What is Tarfa?" page, emitted at build as static pages (vite.config.ts) and served at
// ABOUT_PATHS. Readable before anything is paired, by people who have never heard of Tarfa.
import { ABOUT_PATHS } from './about-paths';
import { ABOUT_TEXT } from './about-text';
import type { Language } from './i18n/language';
import { LEGAL_PATHS, SOURCE_URL } from './legal-pages';
import { escapeHtml, renderStaticPage } from './static-page';

const GUIDE_URL = `${SOURCE_URL}/blob/main/docs/GUIDE.md`;
const SETUP_URL = `${SOURCE_URL}/blob/main/docs/SETUP-MACHINE.md`;

const otherLanguage: Record<Language, Language> = { en: 'fr', fr: 'en' };

function link(href: string, label: string): string {
  return `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
}

function items(list: { title: string; body: string }[]): string {
  return list.map((i) => `<h3>${escapeHtml(i.title)}</h3>\n<p>${escapeHtml(i.body)}</p>`).join('\n');
}

export function renderAboutPage(lang: Language): string {
  const t = ABOUT_TEXT[lang];
  const other = otherLanguage[lang];
  const steps = t.steps
    .map((s) => `<li>${escapeHtml(s.text)}${s.command ? `: <code>${escapeHtml(s.command)}</code>` : ''}</li>`)
    .join('\n');
  const body = `
<p class="note" lang="${other}">${link(ABOUT_PATHS[other], ABOUT_TEXT[lang].otherLanguage)}</p>
<h1>${escapeHtml(t.headline)}</h1>
<p>${escapeHtml(t.lead)}</p>

<h2>${escapeHtml(t.whyTitle)}</h2>
${items(t.why)}

<h2>${escapeHtml(t.ladderTitle)}</h2>
${items(t.ladder)}

<h2>${escapeHtml(t.startTitle)}</h2>
<p>${escapeHtml(t.prerequisites)}</p>
<ol>
${steps}
</ol>
<p>${link(SETUP_URL, t.setupLink)}</p>

<h2>${escapeHtml(t.moreTitle)}</h2>
<ul>
  <li>${link(GUIDE_URL, t.guideLink)}</li>
  <li>${link(SOURCE_URL, t.sourceLink)}</li>
  <li>${link(LEGAL_PATHS.terms, t.terms)} · ${link(LEGAL_PATHS.privacy, t.privacy)}</li>
</ul>
`;
  return renderStaticPage({ lang, title: `Tarfa · ${t.title}`, description: t.description, backLabel: t.back, body });
}
