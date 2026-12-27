import { describe, expect, it } from 'vitest';
import { supportsCodexAdmin } from '../src/gateway.js';

describe('Codex-only administration', () => {
  it.each([undefined, '', '0.39.9', '0.4.0', '0.bad.0', '0.40.0-alpha'])('does not send provider changes to %s', (version) => {
    expect(supportsCodexAdmin(version)).toBe(false);
  });
  it.each(['0.40.0', '0.100.0', '1.0.0'])('uses the new protocol on %s', (version) => {
    expect(supportsCodexAdmin(version)).toBe(true);
  });
});
