import '@testing-library/jest-dom/vitest';
// Testing Library registers its cleanup by itself only where `process` exists.
import '@testing-library/svelte/vitest';
import { commands } from '@vitest/browser/context';
import { afterEach } from 'vitest';

// A test that failed mid-drag would leave the button pressed for the next one.
afterEach(() => commands.mouse([{ type: 'up' }]));
