import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as modules from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ContextAdapter, verifiedClaudeAdapter } from '../src/cloud-context.js';
import { socketBootstrap } from '../src/execution-cloud.js';
import type { ExecutionProfile } from '../src/execution-profile.js';
import { applyCloudContext, effectiveFor, requestedContext, resolveRunContext } from '../src/run-context.js';
import { Gateway } from '../src/server.js';
import { sessionOptions } from '../src/session-policy.js';
import { digestOf, GatewayState, type KeyRecord } from '../src/state.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sr-claude-context-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const model = 'opus[1m]';
const inherited = { model: null, window: null, compact: null };
const explicit = { model, permissionMode: 'plan', modelAutoCompactTokenLimit: 128000 };

function fixture() {
  const state = new GatewayState(dir, undefined, { claudeCompact: true, codexContext: true });
  const user = state.saveUser({ name: 'Test', account: 'sr_claude', enabled: true, revision: 0 }).users[0]!;
  const issue = (name: string) => {
    const key = state.issue(digestOf(name), name, user.id);
    return state.update(key.id, { providers: ['claude', 'codex'],
      policy: { host: false, files: false, native: false, codexWorkspaceOnly: true } });
  };
  const a = issue('A'), b = issue('B');
  state.setContextPolicy({ ...state.contextPolicy,
    server: [{ engine: 'claude', model: '*', defaultCompact: 300000 }],
    keys: {
      [a.id]: [{ engine: 'claude', model, allowCompact: true }],
      [b.id]: [{ engine: 'claude', model, defaultCompact: 150000 }],
    },
  });
  function admission(key: KeyRecord, raw: Record<string, unknown>) {
    const context = resolveRunContext(state, key.id, 'claude', raw);
    return applyCloudContext(state, sessionOptions(key, 'claude', raw), context);
  }
  return { state, a, b, admission };
}

// 合成 provider 保留 CloudCLI 的调用顺序。续聊先解析历史模型，再构造本轮 SDK 选项。
const select = 'sdkOptions.model = options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT;';
const claudeSource = [
  "import {query} from '@anthropic-ai/claude-agent-sdk';",
  "const CLAUDE_PREDEFINED_MODELS = { DEFAULT: 'sonnet' };",
  'function mapCliOptionsToSDK(options) {',
  "  const sdkOptions = { env: {...process.env, CLAUDE_CODE_ENTRYPOINT:'claudecodeui'} };",
  '  sdkOptions.permissionMode = options.permissionMode;',
  '  sdkOptions.resume = options.session;',
  '  sdkOptions.cwd = options.path;',
  '  ' + select,
  "  sdkOptions.settingSources = ['project', 'user', 'local'];",
  "  if (options.effort === 'ultracode') sdkOptions.settings = {ultracode:true, enableWorkflows:true};",
  '  return sdkOptions;',
  '}',
  'export async function run({options, resolved, session, path}) {',
  '  const model = await Promise.resolve(resolved || options.model);',
  '  return query({ options:mapCliOptionsToSDK({...options, model, session, path}) });',
  '}',
].join('\n');

function privateRuntime() {
  const write = (name: string, code: string) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, code);
    return pathToFileURL(path).href;
  };
  const sdk = (name: string, code: string) => {
    const root = 'node_modules/' + name + '/';
    write(root + 'package.json', '{"type":"module","main":"index.js"}');
    return write(root + 'index.js', code);
  };
  const claude: ContextAdapter = {
    provider: write('claude.mjs', claudeSource),
    sdk: sdk('@anthropic-ai/claude-agent-sdk', [
      'export async function query({ options }) {',
      '  const {env, ...other} = options;',
      '  await new Promise(resolve=>setTimeout(resolve, options.resume ? 1 : 15));',
      '  return {...other, entry:env.CLAUDE_CODE_ENTRYPOINT, compact:env.CLAUDE_CODE_AUTO_COMPACT_WINDOW};',
      '}',
    ].join('\n')),
  };
  const codex: ContextAdapter = {
    provider: write('codex.mjs', [
      "import {Codex} from '@openai/codex-sdk';",
      'export function run({options}) {',
      '  const resolvedModel = options.model;',
      '  let codex;',
      '  codex = new Codex();',
      '  return codex.settings;',
      '}',
    ].join('\n')),
    sdk: sdk('@openai/codex-sdk', 'export class Codex {constructor(settings=null){this.settings=settings}}'),
  };
  write('main.mjs', [
    "import {Server} from 'node:net';import {readFileSync} from 'node:fs';",
    "import {run as claude} from './claude.mjs';import {run as codex} from './codex.mjs';",
    "new Server().listen(3001,'127.0.0.1',()=>{});",
    "const input=JSON.parse(readFileSync(0,'utf8'));",
    'const results=await Promise.all(input.map(async args=>{',
    "  try {return await (args.engine==='codex' ? codex : claude)(args);}",
    '  catch(e){return {error:e.message};}',
    '}));',
    'console.log(JSON.stringify({results, global:process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW}));',
  ].join('\n'));
  const settings = '{"autoCompactWindow":222222}';
  write('.claude/settings.json', settings);
  // 用进程内监听器代替网络。仅执行生产钩子，加载合成包，不带入宿主环境或凭据。
  const listener = 'data:text/javascript;base64,' + Buffer.from(
    "import {Server} from 'node:net';Server.prototype.listen=function(options,cb){" +
    "if(options.path!=='fixture'||!options.exclusive)throw Error('listener');cb();return this};",
  ).toString('base64');
  const launch = (input: unknown[], primary: ContextAdapter, secondary?: ContextAdapter) =>
    spawnSync(process.execPath, ['--import', listener, '--import', socketBootstrap('fixture', secondary, primary), 'main.mjs'], {
      cwd: dir, windowsHide: true, timeout: 10_000, encoding: 'utf8', input: JSON.stringify(input),
      env: { HOME: dir, USERPROFILE: dir, TMPDIR: dir, TMP: dir, TEMP: dir, SystemRoot: process.env.SystemRoot,
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '333333' },
    });
  const run = (input: unknown[], both = false) => {
    const child = launch(input, claude, both ? codex : undefined);
    expect(child.status, child.stderr || child.error?.message).toBe(0);
    expect(readFileSync(join(dir, 'claude.mjs'), 'utf8')).toBe(claudeSource);
    expect(readFileSync(join(dir, '.claude/settings.json'), 'utf8')).toBe(settings);
    const data = JSON.parse(child.stdout);
    expect(data.global).toBe('333333');
    return data.results as unknown[];
  };
  return { run, launch, claude, codex };
}

describe.skipIf(typeof modules.registerHooks !== 'function')('private Claude adapter', () => {
  it('isolates simultaneous calls to the same model, preserves resume, effort and approval, and leaves defaults alone', () => {
    const { a, b, admission } = fixture();
    const first = admission(a, { ...explicit, effort: 'ultracode' });
    const second = admission(b, { model, permissionMode: 'default' });
    const defaults = { srContext: inherited };
    const result = privateRuntime().run([
      { options: first, path: '/private/a' },
      { options: second, resolved: model, session: 'saved-b', path: '/private/b' },
      { options: defaults }, { options: admission(a, { model }) },
    ]);
    const common = { entry: 'claudecodeui', settingSources: ['project', 'user', 'local'] };
    expect(result).toEqual([
      { ...common, model, compact: '128000', permissionMode: 'plan', cwd: '/private/a',
        settings: { ultracode: true, enableWorkflows: true } },
      { ...common, model, compact: '150000', permissionMode: 'default', cwd: '/private/b', resume: 'saved-b' },
      { ...common, model: 'sonnet', compact: '333333' },
      { ...common, model, compact: '300000' },
    ]);
  });

  it('does not run with an incomplete marker, a hard window, a different resumed model, or an invalid compact size', () => {
    const valid = { model, window: null, compact: 100000 };
    const invalid = [
      undefined, {}, [], null, { model, compact: 100000 }, { window: null, compact: 100000 }, { model, window: null },
      { ...valid, window: 1000000 }, { ...valid, compact: 99999 }, { ...valid, compact: 100000.5 },
      { ...valid, compact: '100000' }, { ...valid, compact: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, model: null }, { ...valid, model: 'sonnet' }, { ...valid, settings: {} },
    ];
    const cases = [
      ...invalid.map(srContext => ({ options: { model, srContext } })),
      { options: { model, srContext: valid }, session: 'resume-a', resolved: 'opus' },
    ];
    const result = privateRuntime().run(cases);
    expect(result).toHaveLength(cases.length);
    for (const row of result) expect(row).toEqual({ error: expect.stringContaining('Claude') });
  });

  it('can install the Codex adapter alongside Claude without sharing settings', () => {
    const { a, admission } = fixture();
    const result = privateRuntime().run([
      { options: admission(a, { ...explicit, modelAutoCompactTokenLimit: 100000 }) },
      { engine: 'codex', options: { model: 'alpha', srContext: { model: 'alpha', window: 110000, compact: 80000 } } },
      { options: admission(a, explicit), session: 'second' },
    ], true);
    expect(result[0]).toMatchObject({ compact: '100000' });
    expect(result[1]).toEqual({ config: { model_context_window: 110000, model_auto_compact_token_limit: 80000 } });
    expect(result[2]).toMatchObject({ compact: '128000', resume: 'second' });
  });

  it('rejects a changed SDK, missing provider or non-unique call site before accepting sessions', () => {
    const { claude, codex, launch } = privateRuntime();
    for (const adapter of [{ ...claude, sdk: claude.sdk + '.other' }, { ...claude, provider: claude.provider + '.other' }]) {
      const child = launch([], adapter, codex);
      expect(child.status).not.toBe(0);
      expect(child.stderr).toMatch(/Unexpected Claude SDK|Claude provider not verified/);
    }
    for (const source of [claudeSource.replace(select, ''), claudeSource + '\n// ' + select]) {
      writeFileSync(join(dir, 'claude.mjs'), source);
      const child = launch([], claude);
      expect(child.status).not.toBe(0);
      expect(child.stderr).toContain('Unsupported Claude provider');
    }
  }, 20_000);
});

describe('Claude admission in GatewayState', () => {
  it('limits overrides to the permitted key, removes SDK-only input and preserves just the authorized draft for retries', () => {
    const { state, a, b, admission } = fixture();
    const effective = effectiveFor(state, a.id, 'claude', model);
    expect(effective).toMatchObject({ windowSupported: false, canWindow: false, compactSupported: true,
      canCompact: true, defaultCompact: 300000 });
    expect(effectiveFor(state, b.id, 'claude', model)).toMatchObject({ canCompact: false, defaultCompact: 150000 });
    const proposed = {
      ...explicit, contextRevision: effective.revision, srContext: inherited, claudeCompact: true,
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000' }, settings: { autoCompactWindow: 900000 }, extraArgs: { unsafe: null },
    };
    expect(admission(a, proposed)).toEqual({ model, permissionMode: 'plan',
      srContext: { model, window: null, compact: 128000 } });
    expect(admission(b, { model, srContext: proposed.srContext })).toEqual({ model,
      srContext: { model, window: null, compact: 150000 } });
    const context = resolveRunContext(state, a.id, 'claude', proposed);
    expect(requestedContext(proposed, context)).toEqual({ modelAutoCompactTokenLimit: 128000 });
    expect(requestedContext({ model }, resolveRunContext(state, b.id, 'claude', { model }))).toEqual({});
    expect(() => admission(b, proposed)).toThrow(/未授权/);
    expect(() => admission(a, { ...proposed, contextRevision: 0 })).toThrow(/策略已更新/);
    expect(() => admission(a, { ...proposed, model: 'other' })).toThrow(/模型/);
    expect(() => admission(a, { modelAutoCompactTokenLimit: 100000 })).toThrow(/模型/);
    expect(() => admission(a, { ...proposed, modelAutoCompactTokenLimit: 99999 })).toThrow(/100,000/);
    expect(() => admission(a, { ...proposed, modelContextWindow: 500000 })).toThrow(/不支持/);
    state.setContextPolicy({ ...state.contextPolicy, server: [{ engine: 'claude', model: '*', maxWindow: 500000 }] });
    expect(() => admission(a, { model })).toThrow(/不支持/);
  });

  it('does not inherit Claude support from a prior worker, an unverified server or Codex alone', async () => {
    const { a } = fixture();
    expect(await verifiedClaudeAdapter({ engines: ['codex'] } as ExecutionProfile)).toBeUndefined();
    for (const state of [new GatewayState(dir), new GatewayState(dir, undefined, { codexContext: true })]) {
      expect(effectiveFor(state, a.id, 'claude', model)).toMatchObject({ compactSupported: false, canCompact: false });
      expect(() => resolveRunContext(state, a.id, 'claude', { model })).toThrow(/不支持/);
      expect(() => resolveRunContext(state, a.id, 'claude', { ...explicit, claudeCompact: true })).toThrow(/不支持/);
      state.setContextPolicy({ ...state.contextPolicy, enabled: false });
      const legacy = resolveRunContext(state, a.id, 'claude', { model });
      expect(applyCloudContext(state, { model }, legacy)).toEqual({ model });
      expect(() => resolveRunContext(state, a.id, 'claude', explicit)).toThrow(/不支持/);
    }
  });

  it('does not label a global settings value as a historical session limit on a verified worker', () => {
    const { state } = fixture();
    const path = join(dir, 'settings.json');
    writeFileSync(path, '{"autoCompactWindow":222222}');
    const read = (source: GatewayState) => Gateway.prototype.compactWindow.call({
      state: source, config: { claudeSettingsPath: path },
    } as unknown as Gateway);
    expect(read(new GatewayState(dir))).toBe(222222);
    expect(read(state)).toBeUndefined();
  });

  it('requires an active grant even on verified hosts, and scopes an explicit override to a selected model', () => {
    const { state, a, admission } = fixture();
    state.setContextPolicy({ ...state.contextPolicy, keys: {}, server: [] });
    expect(admission(a, { model })).toEqual({ model, srContext: inherited });
    expect(() => admission(a, explicit)).toThrow(/未授权/);
    state.setContextPolicy({ ...state.contextPolicy, keys: { [a.id]: [{ engine: 'claude', model: '*', allowCompact: true }] } });
    expect(() => admission(a, { modelAutoCompactTokenLimit: 100000 })).toThrow(/模型/);
    expect(admission(a, { model })).toEqual({ model, srContext: { model, window: null, compact: null } });
    expect(admission(a, { model, modelAutoCompactTokenLimit: 100000 })).toEqual({
      model, srContext: { model, window: null, compact: 100000 },
    });
  });

  it.each([true, false])('can read an old below-minimum rule (enabled=%s) but never dispatches or saves that value', enabled => {
    const { a } = fixture();
    const path = join(dir, 'state.json');
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    stored.contextPolicy = { enabled, revision: 4, server: [{ engine: 'claude', model: '*', defaultCompact: 90000 }], keys: {} };
    writeFileSync(path, JSON.stringify(stored));
    const worker = new GatewayState(dir, undefined, { claudeCompact: true });
    expect(worker.contextPolicy).toEqual(stored.contextPolicy);
    expect(() => worker.setContextPolicy(worker.contextPolicy)).toThrow(/100,000/);
    const resolve = () => resolveRunContext(worker, a.id, 'claude', { model });
    if (enabled) expect(resolve).toThrow(/100,000/);
    else expect(resolve()).not.toHaveProperty('modelAutoCompactTokenLimit');
  });
});
