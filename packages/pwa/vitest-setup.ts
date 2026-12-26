import '@testing-library/jest-dom/vitest';
// Unmounts what each test rendered, in both projects: by itself, Testing Library does it only with
// vitest's globals and where `process` exists.
import '@testing-library/svelte/vitest';

// jsdom has no Web Animations API. Svelte's animate:flip directive unconditionally calls
// element.getAnimations() (regardless of transition duration) before repositioning a row,
// so any test that reduces the workspace list needs this stubbed to a no-op.
if (typeof Element.prototype.getAnimations !== 'function') {
  Element.prototype.getAnimations = () => [];
}
