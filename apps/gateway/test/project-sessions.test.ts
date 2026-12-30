import { expect, it, vi } from 'vitest';
import type { CloudCli } from '../src/cloudcli.js';
import type { CloudProject } from '../src/ownership.js';
import { ProjectSessions } from '../src/project-sessions.js';

const item = (id: string, index: number) => ({ id, lastActivity: new Date(1_800_000_000_000 - index * 1000).toISOString() });

function fixture(size: number, aliases: string[]) {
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
    isThread: id => aliases.includes(id), threadCount: () => aliases.length,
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
