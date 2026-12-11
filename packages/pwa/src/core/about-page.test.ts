import { describe, expect, it } from 'vitest';
import { renderAboutPage } from './about-page';
import { ABOUT_TEXT } from './about-text';
import { ABOUT_PATHS } from './about-paths';
import { LEGAL_PATHS, SOURCE_URL } from './legal-pages';
import { escapeHtml, STATIC_PAGE_CSP } from './static-page';
import { LANGUAGES } from './i18n/language';

describe('renderAboutPage', () => {
  it.each(LANGUAGES)('renders %s with its own html lang and headline', (lang) => {
    const html = renderAboutPage(lang);
    expect(html).toContain(`<html lang="${lang}">`);
    expect(html).toContain(escapeHtml(ABOUT_TEXT[lang].headline));
  });

  it.each(LANGUAGES)('runs no script and carries the legal CSP (%s)', (lang) => {
    const html = renderAboutPage(lang);
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain(STATIC_PAGE_CSP);
  });

  it('links each language to the other', () => {
    expect(renderAboutPage('en')).toContain(`href="${ABOUT_PATHS.fr}"`);
    expect(renderAboutPage('fr')).toContain(`href="${ABOUT_PATHS.en}"`);
  });

  it.each(LANGUAGES)('links the guide, the setup, the terms and the privacy notice (%s)', (lang) => {
    const html = renderAboutPage(lang);
    expect(html).toContain(`${SOURCE_URL}/blob/main/docs/GUIDE.md`);
    expect(html).toContain(`${SOURCE_URL}/blob/main/docs/SETUP-MACHINE.md`);
    expect(html).toContain(`href="${LEGAL_PATHS.terms}"`);
    expect(html).toContain(`href="${LEGAL_PATHS.privacy}"`);
  });

  it.each(LANGUAGES)('is indexable, with a description (%s)', (lang) => {
    const html = renderAboutPage(lang);
    expect(html).toContain(`<meta name="description" content="${escapeHtml(ABOUT_TEXT[lang].description)}">`);
    expect(html).not.toMatch(/noindex/i);
  });

  it.each(LANGUAGES)('names no competitor (%s)', (lang) => {
    expect(renderAboutPage(lang)).not.toMatch(/anthropic|remote control|claude desktop/i);
  });

  it.each(LANGUAGES)('shows each start step command as code (%s)', (lang) => {
    const html = renderAboutPage(lang);
    for (const step of ABOUT_TEXT[lang].steps) {
      if (step.command) expect(html).toContain(`<code>${escapeHtml(step.command)}</code>`);
    }
  });
});
