import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { digestOf, GatewayState, policyOf } from '../src/state.js';
import { UserEnvironments } from '../src/user-environment.js';

let dir: string, state: GatewayState, environments: UserEnvironments;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sr-user-state-'));
  state = new GatewayState(dir);
  environments = new UserEnvironments(state, dir);
});
afterEach(() => rmSync(dir, { force: true, recursive: true, maxRetries: 5 }));
function save(name: string, patch: object = {}) {
  return state.saveUser({ name, enabled: true, revision: state.directory.revision, ...patch }).users.find(u => u.name === name)!;
}

describe('explicit user and credential identities', () => {
  it('leaves no temporary state, expanded grants or phantom projects after a failed write', () => {
    const owner = save('account');
    const record = state.issue(digestOf('failed-write'), 'original', owner.id);
    state.assignProject(record.id, '/kept');
    const active = state.byId(record.id);
    const before = structuredClone(active);
    const revision = state.directory.revision;
    const limits = state.limits;
    // Fail the final rename on both Windows and Linux.
    rmSync(join(dir, 'state.json'));
    mkdirSync(join(dir, 'state.json'));
    expect(() => state.update(record.id, { note: 'lost', providers: ['claude'], revoked: true })).toThrow();
    expect(() => state.assignProject(record.id, '/new', true)).toThrow();
    expect(() => state.unassignProject(record.id, '/kept')).toThrow();
    expect(() => state.setLimits({ queue: 63 })).toThrow();
    expect(() => state.setContext('session', 'signature')).toThrow();
    expect(() => state.setPrompt(record.id, '/kept', 'before', 'after')).toThrow();
    expect(() => state.touch(record.id)).toThrow();
    expect(() => state.resetUsage(record.id)).toThrow();
    expect(state.byDigest(record.digest)).toBe(active);
    expect(active).toEqual(before);
    expect(state.directory.revision).toBe(revision);
    expect(state.limits).toEqual(limits);
    expect(state.contextOf('session')).toBeUndefined();
    expect(readdirSync(dir)).toEqual(['state.json']);
    rmSync(join(dir,'state.json'), { recursive: true });
    state.update(record.id, { note: 'committed' });
    expect(active.note).toBe('committed');
    expect(new GatewayState(dir).byId(record.id)).toEqual(active);
  });
  it('never infers a user from a name or a project, protects old records and refuses an ambiguous move', () => {
    const old = state.issue(digestOf('old'), '同名');
    const empty = state.issue(digestOf('empty'), '待处理');
    state.assignProject(old.id, '/existing');
    const u = save('同名');
    expect(state.byDigest(old.digest)?.userId).toBeUndefined();
    expect(() => state.bindUser(old.id, u.id, 1)).toThrow(/迁移/);
    expect(() => state.update(old.id, { policy: { ...policyOf(old), personalSkills: true } })).toThrow(/用户/);
    expect(() => state.bindUser(empty.id, u.id, 0)).toThrow(/刷新/);
    const key = state.bindUser(empty.id, u.id, state.directory.revision);
    expect(key.userId).toBe(u.id);
    expect(policyOf(key)).toMatchObject({ nativeOnly: true, native: true, host: false });
    expect(() => state.bindUser(empty.id, u.id, state.directory.revision)).toThrow(/迁移/);
    expect(() => state.issue(digestOf('new'))).toThrow(/用户/);
    expect(() => state.issue(old.digest, '', u.id)).toThrow(/用户/);
    expect(new GatewayState(dir).byId(old.id)).toEqual(state.byId(old.id));
  });

  it('shares personal home but never projects between keys and persists disable across restart', () => {
    const a = save('甲'), b = save('乙');
    const [one, two, other] = [a, a, b].map((u, i) => state.issue(digestOf('id-' + i), '', u.id));
    const own = environments.forKey(one!)!, second = environments.forKey(two!)!, foreign = environments.forKey(other!)!;
    expect(own.home).toBe(second.home);
    expect(own.codexHome).not.toBe(foreign.codexHome);
    expect(own.env).toMatchObject({ HOME: own.home, USERPROFILE: own.home, CODEX_HOME: own.codexHome });
    for (const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','SSH_AUTH_SOCK','CF_TICKET_FILE','NODE_OPTIONS']) {
      expect(own.env[key]).toBeUndefined();
    }
    const marker = join(own.codexHome, 'test.md');
    writeFileSync(marker, '保留');
    state.assignProject(one!.id, '/alpha');
    expect(state.byId(two!.id).projects).toEqual([]);
    save('甲', { userId: a.id, enabled: false });
    const reloaded = new GatewayState(dir);
    for (const k of [one!, two!]) {
      expect(reloaded.byDigest(k.digest)).toBeUndefined();
      expect(reloaded.byId(k.id).revokedAt).toBeNull();
      expect(() => environments.forKey(k)).toThrow();
    }
    expect(reloaded.byDigest(other!.digest)?.userId).toBe(b.id);
    expect(() => state.issue(digestOf('disabled'), '', a.id)).toThrow();
    save('甲新名', { userId: a.id });
    expect(readFileSync(marker, 'utf8')).toBe('保留');
    expect(state.byDigest(one!.digest)?.projects).toEqual(['/alpha']);
  });

  it('keeps stable owner and paths on rotation, never reauthorizes an old digest', () => {
    const u = save('甲'), key = state.issue(digestOf('original'), '', u.id);
    state.assignProject(key.id, '/alpha');
    const next = digestOf('next'), revision = state.directory.revision;
    expect(() => state.rotate(key.id, next, revision - 1)).toThrow(/刷新/);
    const updated = state.rotate(key.id, next, revision);
    expect(updated).toMatchObject({ id: key.id, digest: next, userId: u.id, projects: ['/alpha'] });
    expect(state.rotate(key.id, next, revision)).toEqual(updated);
    expect(state.byDigest(key.digest)).toBeUndefined();
    expect(new GatewayState(dir).byDigest(next)?.id).toBe(key.id);
    expect(() => state.issue(key.digest, '', u.id)).toThrow();
    state.update(key.id, { revoked: true });
    expect(state.byDigest(next)).toBeUndefined();
    expect(state.user(u.id)).toEqual(u);
    state.update(key.id, { revoked: false });
    expect(state.byDigest(next)?.projects).toEqual(['/alpha']);
  });

  it('guards identity revisions, independent accounts and pending project reviews', () => {
    const u = save('甲');
    expect(() => save('甲')).toThrow();
    expect(() => save('乙', { revision: 0 })).toThrow();
    for (const bad of [{ uid: 1 }, { home: '/tmp' }, { enabled: 1 }, { account: 'root' }, { account: 'sr-shared' }, { limits: { cpuPercent: -1 } }]) {
      expect(() => save('乙', bad)).toThrow();
    }
    const b = save('乙', { account: 'sr_beta' });
    expect(() => save('第三人', { account: b.account })).toThrow();
    const userKey = state.issue(digestOf('b'), '', b.id);
    expect(() => environments.forKey(userKey)).toThrow(/执行服务/);
    const key = state.issue(digestOf('a'), '', u.id);
    state.assignProject(key.id, '/alpha', true);
    expect(() => save('甲', { userId: u.id, account: 'other' })).toThrow(/迁移/);
    expect(() => state.approveSkills(key.id, '/other', state.directory.revision)).toThrow();
    expect(state.approveSkills(key.id, '/alpha', state.directory.revision).skillReview).toEqual([]);
    expect(() => state.approveSkills(key.id, '/alpha', state.directory.revision)).toThrow();
    for (const patch of [{ nativeOnly: false }, { personalSkills: 1 }, { restrictReads: true, publicSkills: true }]) {
      expect(() => state.update(key.id, { policy: { ...policyOf(key), ...patch } })).toThrow();
    }
    expect(() => state.update(key.id, { policy: { ...policyOf(key), personalSkills: true, publicSkills: true } })).not.toThrow();
  });

  it('invalidates legacy review after reassignment even before any user has been created', () => {
    const key = state.issue(digestOf('legacy'));
    state.assignProject(key.id, '/alpha', true);
    const seen = state.directory.revision;
    state.unassignProject(key.id, '/alpha');
    state.assignProject(key.id, '/alpha', true);
    expect(state.directory.revision).toBeGreaterThan(seen);
    expect(() => state.approveSkills(key.id, '/alpha', seen)).toThrow(/刷新/);
    expect(state.issue(digestOf('legacy-b')).userId).toBeUndefined();
  });

  it('never reissues a deleted mapped credential to a different user', () => {
    const a = save('甲'), b = save('乙');
    const key = state.issue(digestOf('single'), '', a.id);
    state.update(key.id, {revoked: true});
    state.remove(key.id);
    expect(() => new GatewayState(dir).issue(key.digest, '', b.id)).toThrow(/退役/);
  });

  it('rejects orphaned mappings on restart instead of falling back to the shared home', () => {
    const u = save('甲');
    state.issue(digestOf('active'), '', u.id);
    const path = join(dir, 'state.json');
    const data = JSON.parse(readFileSync(path, 'utf8'));
    delete data.directory;
    writeFileSync(path, JSON.stringify(data));
    expect(() => new GatewayState(dir)).toThrow();
  });

  it('switches public skills atomically, detects changed snapshots and rejects client paths', () => {
    const catalog = environments.catalog;
    const input = { name: 'test-name', description: '中文说明', instructions: '安全样例' };
    expect(() => catalog.publish({ revision: 0, skill: { ...input, name: '../other' } })).toThrow();
    const first = catalog.publish({ revision: 0, skill: input });
    const a = catalog.root();
    expect(() => catalog.publish({ revision: 0, remove: input.name })).toThrow(/刷新/);
    const next = { ...input, instructions: '新样例' };
    const second = catalog.publish({ revision: first.revision, skill: next });
    const b = catalog.root();
    expect(a).not.toBe(b);
    expect(readFileSync(join(a, input.name, 'SKILL.md'), 'utf8')).toContain(input.instructions);
    expect(readFileSync(join(b, input.name, 'SKILL.md'), 'utf8')).toContain(next.instructions);
    expect(new UserEnvironments(state, dir).catalog.list()).toEqual(second);
    mkdirSync(join(b, 'other'));
    expect(() => catalog.root()).toThrow(/公共技能/);
    expect(catalog.publish({ revision: second.revision, remove: next.name }).skills).toEqual([]);
    expect(existsSync(join(catalog.root(), next.name))).toBe(false);
  });
});
