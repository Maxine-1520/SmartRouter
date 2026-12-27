import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// A clean source checkout has no gateway/dist. Tests exercise the live-version
// guard, never deployment. Only Vitest substitutes this build-time resource.
export default defineConfig({
  test: {
    alias: [{
      find: /^.*\/gateway\/dist\/claudefans-gateway\.mjs\?raw$/,
      replacement: fileURLToPath(new URL('./test/fixtures/gatewayBundle.ts', import.meta.url)),
    }],
  },
});
