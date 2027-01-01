#!/usr/bin/env node
// 在命令实际执行的机器上运行。网关只接收任务登记和退出状态，不接收命令行、日志或环境。
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, renameSync, openSync, closeSync, lstatSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const usage = 'node tools/smartrouter-task.mjs SESSION [notify|success|analyze] [--server] [--foreground] -- PROGRAM [ARGS...]';
const dir = resolve('.smartrouter-tasks');
const ticket = process.env.SMARTROUTER_TICKET;
delete process.env.SMARTROUTER_TICKET;
function auth() {
  if (!ticket?.startsWith('cf2.')) throw Error('请通过执行环境配置 SMARTROUTER_TICKET');
  const {u,k} = JSON.parse(Buffer.from(ticket.slice(4),'base64url').toString());
  const url = new URL(u);
  if (url.protocol !== 'https:' || url.username || url.password || !/^[a-zA-Z0-9_-]{43}$/.test(k)) throw Error('连接信息无效');
  return {origin:url.origin,key:k};
}

async function main() {
  if (args[0] === '--help') return console.log(usage);
  const {origin,key} = auth();
  mkdirSync(dir,{recursive:true,mode:0o700});
  if (lstatSync(dir).isSymbolicLink()) throw Error('日志目录不能是链接');
  const retry = args[0] === '--retry';
  const worker = args[0] === '--worker';
  const id = retry || worker ? args[1] : randomUUID();
  if (!id || !/^[a-f0-9-]{36}$/.test(id)) throw Error('任务 ID 无效');
  const file = join(dir,id+'.json');
  const log = join(dir,id+'.log');
  const argv = worker ? args.slice(2) : args;
  const sessionId = retry ? JSON.parse(readFileSync(file,'utf8')).sessionId : argv[0];
  if (!/^[\w-]{1,128}$/.test(sessionId)) throw Error(usage);
  const report = async data => {
    const endpoint = origin+'/v1/sessions/'+sessionId+'/tasks';
    const res = await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(data)});
    if (!res.ok) throw Error('网关未接受任务状态，HTTP '+res.status);
    return res.json();
  };
  const persist = result => {
    const temp = file+'.'+randomUUID();
    writeFileSync(temp,JSON.stringify({sessionId,origin,...result}),{flag:'wx',mode:0o600});
    renameSync(temp,file);
  };
  if (retry) {
    const data = JSON.parse(readFileSync(file,'utf8'));
    if (data.origin!==origin || data.event!=='end' || data.id!==id) throw Error('无法补报此任务');
    await report({event:'end',id,source:data.source,exitCode:data.exitCode,stopped:data.stopped});
    return;
  }
  const at = argv.indexOf('--');
  const opts = argv.slice(0,at);
  const [program,...rest] = argv.slice(at+1);
  const flags = opts.slice(1);
  const mode = flags[0]?.startsWith('--') ? 'notify' : flags.shift() ?? 'notify';
  if (at<1 || !program || !['notify','success','analyze'].includes(mode) ||
      flags.some(flag => flag !== '--foreground' && flag !== '--server')) throw Error(usage);
  const source = opts.includes('--server') ? 'server' : 'host';
  if (!worker) {
    const start = {event:'start',source,id,mode,description:basename(program)};
    await report(start);
    persist(start);
    console.log('任务',id,'日志',log);
    if (!opts.includes('--foreground')) {
      const child = spawn(process.execPath,[fileURLToPath(import.meta.url),'--worker',id,...args],{
        detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,SMARTROUTER_TICKET:ticket}});
      await new Promise((ok,fail)=>{child.once('spawn',ok);child.once('error',fail);});
      child.unref();
      return;
    }
  }
  const fd = openSync(log,'wx',0o600);
  let child;
  const result = await new Promise(resolve => {
    child = spawn(program,rest,{shell:false,windowsHide:true,stdio:['ignore',fd,fd]});
    child.once('error',()=>resolve({exitCode:127,stopped:false}));
    child.once('exit',(code,signal)=>resolve({exitCode:code ?? 1,stopped:!!signal}));
    process.once('SIGINT',()=>child.kill('SIGINT'));
    process.once('SIGTERM',()=>child.kill('SIGTERM'));
  });
  closeSync(fd);
  const data = {event:'end',id,source,...result};
  persist(data);
  for(let attempt=0;;attempt++) {
    try { await report(data); break; }
    catch(error) {
      if (attempt>=5) throw Error('结果保存在本地。恢复连接后使用 --retry '+id+' 补报');
      await delay(1000*2**attempt);
    }
  }
  process.exitCode = result.exitCode;
}

main().catch(e=>{ console.error(e instanceof SyntaxError ? '数据格式无效' : e.message); process.exitCode=1; });
