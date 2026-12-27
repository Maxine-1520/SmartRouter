import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexTiers } from '../src/tiers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
});

const priority = [{ id: 'priority', name: 'Fast' }];
const model = { id: 'id-a', model: 'model-a', serviceTiers: priority };
type Scenario = {
  version?: string; auth?: unknown; config?: unknown; pages?: unknown[];
  failure?: string; pause?: string; changeConfig?: boolean;
};

function fixture(data: Scenario = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cfgw-tiers-'));
  dirs.push(home);
  const bin = join(home, 'fake.cjs');
  const scenario = join(home, 'scenario.json');
  const save = (options: Scenario) => writeFileSync(scenario, JSON.stringify(options));
  save(data);
  writeFileSync(bin, String.raw`
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const data = JSON.parse(readFileSync('scenario.json', 'utf8'));
let page = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  appendFileSync('trace', JSON.stringify({ method, params }) + '\n');
  if (method === data.pause) return;
  if (method === data.failure) return console.log(JSON.stringify({ id, error: { message: 'do not leak' } }));
  let result;
  switch (method) {
    case 'initialize':
      result = { userAgent: params.clientInfo.name + '/' + (data.version ?? '0.180.0') + ' (fixture)' }; break;
    case 'account/read':
      result = data.auth ?? { account: { type: 'chatgpt' } }; break;
    case 'config/read':
      result = data.config ?? { config: { features: {} } }; break;
    case 'model/list':
      if (data.changeConfig) writeFileSync('config.toml', 'features.fast_mode=false');
      result = data.pages ? data.pages[page++] : { data: [${JSON.stringify(model)}], nextCursor: null }; break;
    default: process.exit(1);
  }
  console.log(JSON.stringify({ id, result }));
});
`);
  return {
    home, save, tiers: new CodexTiers({ codexHome: home, codexBin: bin }),
    trace: () => readFileSync(join(home, 'trace'), 'utf8').trim().split('\n')
      .map(row => JSON.parse(row) as { method: string; params: unknown }),
  };
}

describe('Codex per-turn priority discovery', () => {
  it('accepts only explicit priority tiers on visible models, follows cursors and denies ambiguous IDs', async () => {
    const { tiers, trace } = fixture({ pages: [
      { data: [
        null, model, { id: 'disabled', serviceTiers: priority, enabled: false },
        { model: 'hidden', serviceTiers: priority, hidden: true },
        { model: 'unavailable', serviceTiers: priority, available: false },
        { model: 'tier-off', serviceTiers: [{ id: 'priority', disabled: true }] },
        { model: 'other', serviceTiers: [{ id: 'fast' }], additionalSpeedTiers: ['priority'] },
        { model: 'invalid', serviceTiers: priority, disabled: 'false' },
        { id: 'bad id', serviceTiers: priority }, { id: 'ambiguous', serviceTiers: priority },
      ], nextCursor: 'second' },
      { data: [{ id: 'ambiguous' }, { model: 'model-b', serviceTiers: priority }], nextCursor: null },
    ] });
    const result = await Promise.all(Array.from({ length: 12 }, () => tiers.priority()));
    for (const models of result) expect([...models].sort()).toEqual(['id-a', 'model-a', 'model-b']);
    (result[0] as Set<string>).clear();
    expect((await tiers.priority()).size).toBe(3);
    expect(trace().slice(1)).toEqual([
      { method: 'account/read', params: { refreshToken: false } },
      { method: 'config/read', params: { includeLayers: false } },
      { method: 'model/list', params: { includeHidden: false, limit: 100 } },
      { method: 'model/list', params: { includeHidden: false, limit: 100, cursor: 'second' } },
    ]);
  });

  it.each<[string, Scenario]>([
    ['old CLI', { version: '0.179.0' }],
    ['unknown new CLI', { version: '0.180.01' }],
    ['custom CLI', { version: '0.180.0-custom' }],
    ['logged out', { auth: { account: null } }],
    ['malformed account', { auth: { account: { type: ['chatgpt'] } } }],
    ['disabled fast_mode', { config: { config: { features: { fast_mode: false } } } }],
    ['malformed features', { config: { config: { features: { fast_mode: 'true' } } } }],
    ['RPC error', { failure: 'model/list' }],
    ['invalid data on later page', { pages: [{ data: [model], nextCursor: 'next' }, { data: {} }] }],
    ['cursor loop', { pages: Array(2).fill({ data: [model], nextCursor: 'repeat' }) }],
    ['config changed during RPC', { changeConfig: true }],
  ])('fails closed with %s', async (_, data) => {
    const { tiers, trace } = fixture(data);
    expect((await tiers.priority()).size).toBe(0);
    if (data.version) expect(trace().map(row => row.method)).toEqual(['initialize']);
    if (data.auth || data.config) expect(trace().some(row => row.method === 'model/list')).toBe(false);
  });

  it('invalidates a positive and negative cache when the account or config changes', async () => {
    const { tiers, trace, save, home } = fixture({ auth: { account: { type: 'apiKey' } } });
    expect((await tiers.priority()).has('model-a')).toBe(true);
    save({ auth: { account: null } });
    writeFileSync(join(home, 'auth.json'), '{}');
    expect((await tiers.priority()).size).toBe(0);
    save({ config: { config: { features: { fast_mode: true } } } });
    expect((await tiers.priority()).size).toBe(0);
    writeFileSync(join(home, 'config.toml'), 'features.fast_mode=true');
    expect((await tiers.priority()).has('id-a')).toBe(true);
    expect(trace().filter(item => item.method === 'initialize')).toHaveLength(3);
  });

  it('handles a missing launcher and a non-responsive server without returning partial results', async () => {
    const { tiers, home } = fixture({ pause: 'model/list' });
    expect((await new CodexTiers({ codexHome: home, codexBin: false }).priority()).size).toBe(0);
    expect((await tiers.priority()).size).toBe(0);
  }, 10_000);
});
