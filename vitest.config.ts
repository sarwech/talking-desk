import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * The tests run against a persona of their own (test/fixtures/persona), not yours: editing
 * persona/ never breaks them. The integration tests build the site with the same one.
 */
const PERSONA = fileURLToPath(new URL('./test/fixtures/persona', import.meta.url));
process.env.PERSONA_DIR = PERSONA;

export default defineConfig({
  resolve: { alias: { '@persona': PERSONA } },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    env: { PERSONA_DIR: PERSONA },
  },
});
