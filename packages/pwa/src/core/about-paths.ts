// Where the /about page is served in each language. The app imports only this module, so the
// page's text (about-text.ts) stays out of its bundle.
import type { Language } from './i18n/language';

export const ABOUT_PATHS: Record<Language, string> = { en: '/about', fr: '/fr/about' };
export const ABOUT_FILES: Record<Language, string> = { en: 'about.html', fr: 'fr/about.html' };
