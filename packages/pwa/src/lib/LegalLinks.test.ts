import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import LegalLinks from './LegalLinks.svelte';
import { setLanguage } from '../i18n.svelte';

describe('LegalLinks', () => {
  afterEach(() => setLanguage('en'));

  it('links "What is Tarfa?" in English', () => {
    render(LegalLinks);
    expect(screen.getByRole('link', { name: 'What is Tarfa?' }).getAttribute('href')).toBe('/about');
  });

  it('links the French page in French', () => {
    setLanguage('fr');
    render(LegalLinks);
    expect(screen.getByRole('link', { name: 'Qu’est-ce que Tarfa ?' }).getAttribute('href')).toBe('/fr/about');
  });
});
