// 用客户端的 Electron 加载移动网页构建，覆盖 360–390 宽度的内容和输入区。
// 所有网络访问被拒绝，设备原生交互仍需真机验收。
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const assert = require('node:assert/strict');

if (!process.versions.electron) {
  const home = fs.mkdtempSync(path.join(tmpdir(),'sr-phone-'));
  try {
    const electron = require(require.resolve('electron', { paths:[path.resolve(__dirname,'../../client')] }));
    require('node:child_process').execFileSync(electron,
      ['--disable-gpu','--disable-background-networking','--user-data-dir=' + home,__filename],
      { stdio:'inherit',timeout:60000 });
  } finally {
    fs.rmSync(home,{recursive:true,force:true,maxRetries:6,retryDelay:200});
  }
} else {
  const { app, BrowserWindow } = require('electron');
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  app.whenReady().then(async () => {
    const win = new BrowserWindow({width:390,height:844,frame:false,show:false,enableLargerThanScreen:true,
      webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false}});
    const wc = win.webContents;
    wc.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},
      (_d,cb)=>cb({cancel:true}));
    const run = code => wc.executeJavaScript(code);
    const until = async code => {
      for(let i=0;i<100;i++) {
        if (await run(code)) return;
        await sleep(100);
      }
      throw Error('timeout ' + code + ' ' + await run('document.body.innerText.slice(-350)'));
    };
    await win.loadURL('about:blank');
    wc.debugger.attach();
    await wc.debugger.sendCommand('Page.enable');
    await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument',{ source: '(' + (()=>{
      localStorage.setItem('smartrouter.setupDone','1');
      let api;
      Object.defineProperty(window,'claudefans',{get:()=>api,set(base) {
        const policy={native:true,nativeOnly:true,host:false,codexWorkspaceOnly:true,files:true,
          projectSkills:true,publicSkills:true,personalSkills:true,artifactDownload:true};
        const state={status:'connected',keyId:'offline',nativeControls:true,attempts:0,outbox:0,artifacts:true,policy};
        api={...base,conn:{...base.conn,state:async()=>state,onState:()=>()=>{}},api:{...base.api,
          projects:async()=>[{projectId:'p',displayName:'样例',path:'/sample',sessions:[{id:'cx-12345678',summary:'检查标题格式',provider:'codex',engine:'native'}]}],
          me:async()=>({keyId:'offline',policy}),running:async()=>[],interjections:async()=>[],providers:async()=>[{id:'codex',label:'Codex',ready:true}],
          quota:async()=>({}),usage:async()=>({}),scheduled:async()=>[],
          history:async()=>({messages:[{id:'one',kind:'text',role:'assistant',content:'[下载报告](./实验数据/报告.pdf)'}],total:1,hasMore:false}),
          models:async()=>[{value:'fixture',label:'本地模型',effort:{default:'high',values:[{value:'high'}]}}],
          skills:async()=>['admin','user','repo'].map(scope=>({scope,id:scope,name:'generate-report',enabled:true,
            conflict:true,canToggle:scope!=='admin',description:'同名技能 · '+scope})),
        },artifacts:{onProgress:()=>()=>{},resolve:async()=>({name:'报告.pdf',mime:'application/pdf',kind:'pdf',
          size:512,download:true,preview:false,crossProject:false,sourceProject:'示例项目'})}};
      }});
    }).toString()+')()'});
    await win.loadFile(path.resolve(__dirname,'../dist-webapp/index.html'));
    const click = selector => run("document.querySelector("+JSON.stringify(selector)+").click()");
    await until("!!document.querySelector('.mobile-bar button')");
    await click('.mobile-bar button');
    await until("!!document.querySelector('.project-row')");
    await click('.project-row');
    await until("!!document.querySelector('.session-row')");
    await click('.session-row');
    await until('!!document.querySelector(\'.composer [aria-label="技能"]\')');
    for(const [width,height] of [[390,844],[360,760]]) {
      win.setSize(width,height);
      await until('innerWidth==='+width);
      await sleep(350);
      const bounds = await run("({width:document.body.scrollWidth,send:document.querySelector('.send-btn').getBoundingClientRect().right})");
      assert.ok(bounds.width <= width && bounds.send <= width && bounds.send>0,JSON.stringify(bounds));
      await click('.composer [aria-label="技能"]');
      await until("document.querySelectorAll('.skill-item').length===3");
      await sleep(380);
      assert.equal(await run("[...document.querySelectorAll('.skill-item button')].every(el=>el.getBoundingClientRect().right<=innerWidth)"),true);
      assert.equal(await run("document.querySelectorAll('.skill-item [role=switch]').length"),2);
      await run("[...document.querySelectorAll('.skill-item')[1].querySelectorAll('button')].find(el=>el.innerText.includes('插入草稿')).click()");
      await until("document.querySelector('.composer textarea').value.includes('$generate-report@user')");
      await sleep(400);
      await click('.sr-artifact');
      await until("document.querySelector('.artifact-dialog')?.innerText.includes('示例项目')");
      await sleep(300);
      assert.equal(await run("document.querySelector('.artifact-dialog').scrollWidth<=document.querySelector('.artifact-dialog').clientWidth+1"),true);
      await click('.ant-modal-close');
      await sleep(350);
      console.log('PASS',width,'mobile web, chat controls, scoped skills, draft and file dialog');
    }
    app.exit(0);
  }).catch(error=>{console.error(error);app.exit(1)});
}
