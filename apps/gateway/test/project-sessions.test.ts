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
  { blockedRead:1, own:[] as string[] },
  { blockedRead:2, own:['row-411'] },
])('rechecks registrations while the upstream request #$blockedRead is pending', async ({blockedRead, own}) => {
  const foreign: string[] = [];
  const { all, p, pages, request } = fixture(500, own, foreign);
  const upstream = request.getMockImplementation()!;
  let started!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve=>{ started = resolve; });
  const paused = new Promise<void>(resolve=>{ resume = resolve; });
  let reads = 0;
  request.mockImplementation(async (method, url) => {
    if (++reads === blockedRead) {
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

it('looks up sparse aliases once for 10,010 upstream summaries and directly pages unrelated projects', async () => {
  const alias = 'thread-12345678';
  const projects = Array.from({length:10}, (_, i) => ({
    projectId:'p'+i, path:'/project-'+i, displayName:'test',
    sessions:Array.from({length:20}, (_,n)=>item('p'+i+'-'+n,n)), sessionMeta:{total:1001,hasMore:true},
  }));
  const data = vi.fn(async () => ({ sessionId:alias, isArchived:false, project:projects[1] }));
  const request = vi.fn(async (_method:string, url:string) => {
    const u = new URL(url,'https://fixture.invalid'), id = u.pathname.split('/')[3]!;
    const start = Number(u.searchParams.get('offset')), limit = Number(u.searchParams.get('limit'));
    const sessions = Array.from({length:Math.min(limit,1001-start)},(_,n)=>{
      const index = start+n;
      return item(id === 'p1' && index === 805 ? alias : id+'-'+index,index);
    });
    return { sessions, total:1001, hasMore:start+limit<1001 };
  });
  const pages = new ProjectSessions({request,data} as unknown as CloudCli, {
    threadIds:()=>[alias], threadCount:()=>1, isThread:id=>id===alias,
  });
  await pages.prepare(projects);
  await pages.prepare(projects);
  for (const p of projects) {
    expect((await pages.preview(p,[])).sessionMeta?.total).toBe(p.projectId==='p1'?1000:1001);
  }
  expect(data).toHaveBeenCalledTimes(1);
  expect(data).toHaveBeenCalledWith('GET','/api/providers/sessions/'+alias);
  expect(request).not.toHaveBeenCalled();
  const deep = await pages.page(projects[0]!,[],450,20);
  expect(deep.sessions?.[0]?.id).toBe('p0-450');
  expect(request).toHaveBeenCalledTimes(1);
  const plusLocal = await pages.page(projects[0]!,[item('local', -1)],450,20);
  expect(plusLocal.sessions?.[0]?.id).toBe('p0-449');
  expect(request).toHaveBeenCalledTimes(2);
  const filtered = await pages.page(projects[1]!,[],804,3);
  expect(filtered.sessions?.map(s=>s.id)).toEqual(['p1-804','p1-806','p1-807']);
  request.mockClear();
  for (const offset of [400,450,500,900]) {
    const page = await pages.page(projects[1]!,[],offset,50);
    expect(page.total).toBe(1000);
    expect(page.sessions?.[0]?.id).toBe('p1-'+(offset>805?offset+1:offset));
  }
  expect(request).toHaveBeenCalledTimes(4);
});

it('falls back to complete filtering if a provider lookup points to a different application session', async () => {
  const alias = 'thread-abcdef12';
  const { p, all, request } = fixture(433,[]);
  all[425]!.id = alias;
  const data = vi.fn(async () => ({sessionId:'another-id',isArchived:false,project:p}));
  const pages = new ProjectSessions({request,data} as unknown as CloudCli, {
    threadIds:()=>[alias], threadCount:()=>1, isThread:id=>id===alias,
  });
  await pages.prepare([p]);
  expect((await pages.preview(p,[])).sessionMeta?.total).toBe(432);
  expect((await pages.page(p,[],425,1)).sessions).toEqual([all[426]]);
  expect(data).toHaveBeenCalledOnce();
});

it.each([[411,0],[4,910]])('rechecks the leading row when an alias moves from %d to %d across a deep page', async (from,to) => {
  const {p, all, pages} = fixture(1001,['row-'+from]);
  const visible = all.filter(r=>r.id !== 'row-'+from);
  await pages.preview(p,[]);
  expect((await pages.page(p,[],300,20)).sessions).toEqual(visible.slice(300,320));
  const [alias] = all.splice(from,1);
  all.splice(to,0,alias!);
  expect((await pages.page(p,[],300,20)).sessions).toEqual(visible.slice(300,320));
});

it('jumps over a long run of aliases without a separate request for each skipped row', async () => {
  const aliases = Array.from({length:880},(_,i)=>'row-'+(420+i));
  const {p, all, pages, request} = fixture(1501,aliases);
  await pages.preview(p,[]);
  request.mockClear();
  const result = await pages.page(p,[],401,20);
  expect(result.sessions).toEqual([...all.slice(401,420),all[1300]]);
  expect(request.mock.calls.length).toBeLessThanOrEqual(2);
});

it('discards the entire scan if the upstream total changes between summary pages', async () => {
  const {p, all, pages, request} = fixture(500,['row-110','row-499']);
  const upstream = request.getMockImplementation()!;
  let reads = 0;
  request.mockImplementation(async (method,url) => {
    if (++reads === 2) all.splice(110,1);
    return { ...await upstream(method,url), total:all.length };
  });
  expect((await pages.preview(p,[])).sessionMeta?.total).toBe(498);
  expect((await pages.page(p,[],300,20)).sessions?.[0]?.id).toBe('row-301');
});

it.each([true,false])('rechecks an archived alias restored before a deep page, local rows: %s', async withLocal => {
  const {p, all, request} = fixture(1001,[]);
  const alias = 'thread-12345678';
  let isArchived = true;
  const data = vi.fn(async () => ({sessionId:alias, isArchived, project:p}));
  const pages = new ProjectSessions({request,data} as unknown as CloudCli, {
    threadIds:()=>[alias], threadCount:()=>1, isThread:id=>id===alias,
  });
  const local = withLocal ? [item('local',-2)] : [];
  const expected = [...local,...all].slice(300,320);
  await pages.prepare([p]);
  await pages.preview(p,local);
  isArchived = false;
  all.unshift(item(alias,-1));
  all.pop();
  const page = await pages.page(p,local,300,20);
  expect(page.sessions).toEqual(expected);
  expect(page.total).toBe(1000+local.length);
  expect((await pages.preview(p,local)).sessionMeta?.total).toBe(page.total);
});

it.each([[411,0],[17,419]])('restarts a scan when one alias crosses the first page boundary from %d to %d', async (from,to) => {
  const {p, all, pages, request} = fixture(500,['row-'+from]);
  const before = all.filter(row=>row.id !== 'row-'+from);
  const upstream = request.getMockImplementation()!;
  let reads = 0;
  request.mockImplementation(async (method,url) => {
    if (++reads === 2) {
      const [alias] = all.splice(from,1);
      all.splice(to,0,alias!);
    }
    return upstream(method,url);
  });
  // Only the hidden row moved. Both sides of the boundary have the same visible sequence.
  const preview = await pages.preview(p,[]);
  expect(preview.sessionMeta?.total).toBe(before.length);
  expect(preview.sessions).toEqual(before.slice(0,20));
  expect((await pages.page(p,[],300,20)).sessions).toEqual(before.slice(300,320));
});

it.each([[200,201],[200,400],[37,260],[2,207],[1,206]])(
  'keeps the last visible row with an upstream cap of %d and %d rows', async (cap,size) => {
    const {p, all, pages, request} = fixture(size,['row-5','row-199']);
    const upstream = request.getMockImplementation()!;
    request.mockImplementation(async (method,url) => {
      const result = await upstream(method,url);
      const offset = Number(new URL(url,'https://fixture.invalid').searchParams.get('offset'));
      const sessions = result.sessions.slice(0,cap);
      return { ...result, sessions, hasMore:offset+sessions.length<size };
    });
    const expected = all.filter(r=>r.id !== 'row-5' && r.id !== 'row-199');
    expect((await pages.preview(p,[])).sessionMeta?.total).toBe(expected.length);
    expect(await pages.page(p,[],expected.length-3,20)).toEqual({
      sessions:expected.slice(-3),total:expected.length,hasMore:false,
    });
    expect(request.mock.calls.length).toBeLessThan(3*size);
  });

it('bounds retries on a moving boundary and never caches a partial scan', async () => {
  const {p, all, pages, request} = fixture(500,['row-411']);
  const upstream = request.getMockImplementation()!;
  let moving = true;
  request.mockImplementation(async (method,url) => {
    if (moving && Number(new URL(url, 'https://fixture.invalid').searchParams.get('offset')) > 0) {
      const position = all[0]!.id === 'row-411' ? 0 : 411;
      const [alias] = all.splice(position,1);
      all.splice(position === 0 ? 411 : 0,0,alias!);
    }
    return upstream(method,url);
  });
  await expect(pages.preview(p,[])).rejects.toMatchObject({status:503,code:'SESSIONS_CHANGED'});
  expect(request).toHaveBeenCalledTimes(6);
  moving = false;
  expect((await pages.preview(p,[])).sessionMeta?.total).toBe(499);
  expect((await pages.page(p,[],300,1)).sessions?.[0]?.id).toBe('row-300');
});
