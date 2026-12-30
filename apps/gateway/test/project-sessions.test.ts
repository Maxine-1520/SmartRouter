import { expect, it, vi } from 'vitest';
import type { CloudCli } from '../src/cloudcli.js';
import type { CloudProject } from '../src/ownership.js';
import { ProjectSessions } from '../src/project-sessions.js';

const item = (id: string, index: number) => ({ id, lastActivity: new Date(1_800_000_000_000 - index * 1000).toISOString() });

function fixture(size: number, aliases: string[], foreign: string[] = []) {
  const all = Array.from({length:size}, (_, i) => item('row-' + i, i));
  const p: CloudProject = { path:'/project', projectId:'p1', displayName:'fixture', sessions:all.slice(0,20),
    sessionMeta:{total:size, hasMore:size>20} };
  const request = vi.fn(async (_verb: string, url: string) => {
    const q = new URL(url, 'https://fixture.invalid').searchParams;
    const offset = Number(q.get('offset')), limit = Number(q.get('limit'));
    expect(limit).toBeLessThanOrEqual(200);
    return { sessions:all.slice(offset,offset+limit), total:size, hasMore:offset+limit<size };
  });
  const pages = new ProjectSessions({request} as unknown as CloudCli, {
    isThread: id => aliases.includes(id) || foreign.includes(id),
    threadCount: () => aliases.length + foreign.length,
  });
  return { all, p, request, pages };
}

it('counts native aliases even on the last raw page and shares only a snapshot of summaries', async () => {
  const aliases = ['row-11','row-210','row-401'];
  const { all, p, request, pages } = fixture(415, aliases);
  const native = [item('cx-first', -1),item('cx-last', 218.5)]; // third native session is archived
  const wanted = [...all.filter(row=> !aliases.includes(row.id)), ...native].sort((a,b)=>b.lastActivity.localeCompare(a.lastActivity));
  const [a, b] = await Promise.all([pages.preview(p, native), pages.preview(p, native)]);
  expect(a).toEqual(b);
  expect(a.sessionMeta).toEqual({total:414,hasMore:true});
  expect(a.sessions).toEqual(wanted.slice(0,20));
  expect(request).toHaveBeenCalledTimes(3);
  expect((await pages.page(p,native,10,10)).sessions).toEqual(wanted.slice(10,20));
  expect(request).toHaveBeenCalledTimes(3);
  expect(await pages.page(p,native,205,53)).toEqual({sessions:wanted.slice(205,258),total:414,hasMore:true});
  expect(await pages.page(p,native,410,20)).toEqual({sessions:wanted.slice(410),total:414,hasMore:false});
  expect((await pages.preview(p,[])).sessionMeta?.total).toBe(412);
  aliases.push('row-0');
  expect((await pages.preview(p,[])).sessionMeta?.total).toBe(411);
  expect((await pages.preview({...p},[])).sessions).not.toContainEqual(all[0]);
});

it('never republishes an archived original and avoids fetching complete embedded lists', async () => {
  const {p, pages, request} = fixture(2,['row-0']);
  const result = await pages.preview(p,[]);
  expect(result.sessions).toEqual([item('row-1',1)]);
  expect(result.sessionMeta).toEqual({total:1,hasMore:false});
  expect(request).not.toHaveBeenCalled();
  expect((await pages.page(p,[],0,1)).sessions).toEqual([item('row-1',1)]);
});

it('uses direct cloud pagination for ordinary projects and retries a failed snapshot', async () => {
  const aliases: string[] = [];
  const {p, all, pages, request} = fixture(510,aliases);
  expect(await pages.preview(p,[])).toBe(p);
  expect((await pages.page(p,[],415,50)).sessions).toEqual(all.slice(415,465));
  expect(request).toHaveBeenCalledTimes(1);
  aliases.push('row-500');
  request.mockRejectedValueOnce(Error('offline'));
  await expect(pages.preview(p,[])).rejects.toThrow('offline');
  expect((await pages.preview(p,[])).sessionMeta?.total).toBe(509);
});

it.each<{ position: number; own: string[] }>([
  { position:17, own:[] },
  { position:409, own:[] },
  { position:409, own:['row-3'] },
])('excludes an alias indexed under another project at row $position, own aliases $own', async ({position, own}) => {
  // A stale upstream index can list an archived thread from another project, even if
  // the current project has no native history. Its summary must never get a second route.
  const foreign = ['row-' + position];
  const { all, p, pages } = fixture(433, own, foreign);
  const visible = all.filter(row=> !foreign.includes(row.id) && !own.includes(row.id));
  const first = await pages.preview(p, []);
  expect.soft(first.sessionMeta).toEqual({total:visible.length, hasMore:true});
  expect.soft(first.sessions).toEqual(visible.slice(0,20));
  for (const offset of [0,position-1,visible.length-2]) {
    const part = await pages.page(p,[],offset,3);
    expect.soft(part.total).toBe(visible.length);
    expect.soft(part.sessions).toEqual(visible.slice(offset,offset+3));
    expect.soft(part.hasMore).toBe(offset+3<visible.length);
  }
});

it('invalidates a cached summary if another project registers a previously visible thread', async () => {
  const foreign: string[] = [];
  const { all, p, pages } = fixture(430, ['row-410'], foreign);
  expect((await pages.preview(p,[])).sessions).toContainEqual(all[1]);
  foreign.push('row-1');
  const fresh = await pages.preview(p,[]);
  expect(fresh.sessions).not.toContainEqual(all[1]);
  expect(fresh.sessionMeta?.total).toBe(428);
  expect((await pages.page(p,[],1,1)).sessions).toEqual([all[2]]);
});

it.each([
  { blockedOffset:0, own:[] as string[] },
  { blockedOffset:200, own:['row-411'] },
])('rechecks registrations while the upstream page at offset $blockedOffset is pending', async ({blockedOffset, own}) => {
  const foreign: string[] = [];
  const { all, p, pages, request } = fixture(500, own, foreign);
  const upstream = request.getMockImplementation()!;
  let started!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve=>{ started = resolve; });
  const paused = new Promise<void>(resolve=>{ resume = resolve; });
  request.mockImplementation(async (method, url) => {
    if (Number(new URL(url, 'https://fixture.invalid').searchParams.get('offset')) === blockedOffset) {
      started();
      await paused;
    }
    return upstream(method,url);
  });
  // With no known threads, the first request used to return the raw page. With a known
  // thread on the last page, an earlier alias could have been collected before registration.
  const pending = pages.page(p,[],0,20);
  await entered;
  foreign.push('row-5');
  resume();
  const visible = all.filter(row=>!foreign.includes(row.id) && !own.includes(row.id));
  const expected = {sessions:visible.slice(0,20),total:visible.length,hasMore:true};
  expect(await pending).toEqual(expected);
  expect(await pages.page(p,[],0,20)).toEqual(expected);
});
