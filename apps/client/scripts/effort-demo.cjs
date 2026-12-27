#!/usr/bin/env node
// node apps/client/scripts/effort-demo.cjs [--preview]
// Isolated headless composer only. No desktop, account, service or microphone.
// Set FFMPEG to a VP9-capable executable or install Python imageio-ffmpeg.
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const esbuild = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }));

const output = path.resolve(__dirname, '../../../.cf-conversation');
const browserPath = [
  process.env.CODEX_TEST_BROWSER,
  ...['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].flatMap((name) =>
    process.env[name] ? ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map((file) => path.join(process.env[name], file)) : [],
  ),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  chromium.executablePath(),
].find((file) => file && fs.existsSync(file));

async function buildPage(tmp) {
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'conversation-fixture.jsx')],
    outfile: path.join(tmp, 'demo.js'), bundle: true, platform: 'browser', jsx: 'automatic', target: 'chrome132',
    alias: { '@shared': path.resolve(__dirname, '../src/shared') },
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const html = path.join(tmp, 'demo.html');
  fs.writeFileSync(html, '<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="./demo.css"><div id="root"></div><script src="./demo.js"></script></html>');
  return pathToFileURL(html).href;
}


const fps = 30, frames = 236;
const preview = process.argv.includes('--preview');
const result = path.join(output,'effort-demo.webm');

async function record() {
  assert.ok(browserPath, 'A local Chromium-based browser is required.');
  fs.mkdirSync(output,{recursive:true});
  const tmp = fs.mkdtempSync(path.join(output,'effort-capture-'));
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmp;
  delete process.env.CF_TICKET_FILE;
  let browser, encoder;
  try {
    const url = await buildPage(tmp);
    browser = await chromium.launch({executablePath:browserPath,headless:true,args:['--disable-background-networking','--disable-gpu']});
    const page = await browser.newPage({viewport:{width:680,height:572},deviceScaleFactor:2,locale:'zh-CN',
      colorScheme:'light',reducedMotion:'no-preference'});
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route(/^https?:/,route=>route.abort());
    await page.goto(url);
    const input = page.getByLabel('给 Codex 发送消息');
    const trigger = page.locator('.cx-model');
    const slider = page.getByRole('slider',{name:'推理强度'});
    const picker = page.locator('.cx-effort-picker');
    const infinity = page.locator('.cx-infinity');
    await trigger.filter({hasText:'GPT-5.4'}).waitFor();
    await page.evaluate(()=>{
      window.fixture.change({persistentMode:true,capabilities:{nativeSteer:true}});
      window.claudefans.api.history = async () => ({
        messages:[{id:'example',kind:'text',role:'user',content:'演示推理强度选择'}], total:1, hasMore:false,
      });
      window.fixture.navigate('demo');
    });
    await page.locator('.cx-user-text').waitFor();
    await input.press('Alt+m');
    await page.getByRole('option',{name:'GPT-6.3 Astra'}).click();
    await input.press('Control+Shift+m');
    await slider.press('Home');
    assert.equal(await slider.getAttribute('aria-valuetext'),'低');
    await page.keyboard.press('Escape');
    await picker.waitFor({state:'hidden'});
    await page.evaluate(async()=>{ await document.fonts.ready; document.activeElement?.blur(); });
    const rect = await trigger.boundingBox();
    const center = box=>[box.x + box.width/2, box.y + box.height/2];
    const [cx,cy] = center(rect);
    const clip={x:0,y:336,width:680,height:236,scale:2};
    assert.ok(cy > clip.y+132 && cy < clip.y+clip.height,'Unexpected fixture geometry: '+cy);
    const cdp = await page.context().newCDPSession(page);
    const paused = new Date('2026-01-01T12:00:00Z');
    await page.clock.install({time:paused});
    await page.clock.pauseAt(new Date(+paused + 10000));
    await page.evaluate(()=>{
      // Chromium excludes its native pointer from screenshots. Show only the
      // actual fixture pointer coordinates without changing component styles.
      const mark = document.createElement('div');
      mark.style.cssText='position:fixed;z-index:2147483647;width:18px;height:22px;pointer-events:none;filter:drop-shadow(0px 1px 1.5px #0005);';
      mark.innerHTML='<svg viewBox="0 0 18 22" width="18" height="22"><path d="M1 1.5 15 12 9 12.6 12.4 19 9.3 20.5 5.9 14 1 18Z" fill="#151515" stroke="white" stroke-width="1.5" stroke-linejoin="round"/></svg>';
      document.body.appendChild(mark);
      window.addEventListener('pointermove',e=>{
        mark.style.left = (e.clientX-1)+'px'; mark.style.top = (e.clientY-1)+'px';
      });
      const origins = new WeakMap();
      const seen = new Set();
      window.captureAnimations=seen;
      // Seek original Web Animations/CSS transitions at deterministic timestamps.
      // All input is driven by actual pointer or keyboard events.
      window.seekFrame = function(ms){
        for (const a of document.getAnimations()){
          if(!origins.has(a)){ origins.set(a,ms); a.pause(); seen.add(a.animationName||a.transitionProperty||'native'); }
          const age=ms-origins.get(a);
          const duration=a.effect?.getComputedTiming().endTime;
          if(Number.isFinite(duration) && age>=duration) {
            if(a.playState!=='finished') a.finish();
          } else a.currentTime=age;
        }
      };
    });
    const out = path.join(tmp,'capture.webm');
    let complete;
    if(!preview){
      const ffmpeg=process.env.FFMPEG || execFileSync('python',['-B','-c','import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())'],{encoding:'utf8'}).trim();
      encoder=spawn(ffmpeg,['-hide_banner','-loglevel','error','-f','image2pipe','-framerate',String(fps),'-vcodec','png',
        '-i','pipe:0','-an','-c:v','libvpx-vp9','-threads','2','-row-mt','1','-b:v','0','-crf','20','-deadline','realtime',
        '-cpu-used','4','-pix_fmt','yuv420p','-g','60','-map_metadata','-1',out],{stdio:['pipe','ignore','inherit']});
      complete=once(encoder,'close');
    }
    let x=cx-120, y=cy-14, clock=0, level=[], on=[], reset=[];
    const move = async (px,py)=>{ x=px; y=py; await page.mouse.move(x,y); };
    const travel = async (a,b,n,end) => {
      if(n<a||n>b)return;
      if(n===a) travel.start=[x,y];
      const progress=(n-a+1)/(b-a+1);
      const k=.5-Math.cos(progress*Math.PI)/2;
      await move(...end.map((v,i)=>travel.start[i]+(v-travel.start[i])*k));
    };
    await move(x,y);
    const samples = new Set([0,24,46,62,80,106,149,172,206,234]);
    for(let n=0;n<frames;n++){
      const ms=Math.round(n*1000/fps);
      await page.clock.runFor(ms-clock);
      clock=ms;
      if(n===25){
        const rail=await slider.boundingBox();
        const {x:left,y:top,width,height}=rail;
        level=[0,1,2,3,4,5].map(i=>[left+13+(width-26)*i/5,top+height/2]);
        on=center(await infinity.boundingBox());
        reset=center(await page.getByRole('button',{name:'恢复默认推理强度'}).boundingBox());
        console.log('viewport', JSON.stringify({clip,button:[cx,cy],rail,on}));
      }
      await travel(1,10,n,[cx,cy]);
      await travel(25,36,n,level[2]);
      await travel(50,57,n,level[4]);
      await travel(68,74,n,level[5]);
      await travel(82,88,n,on);
      await travel(94,103,n,[on[0]+25,on[1]+23]);
      await travel(158,165,n,on);
      await travel(175,183,n,reset);
      await travel(196,208,n,[cx-120,cy-14]);
      if([12,38,58,75,90,167,185].includes(n))await page.mouse.down();
      if([14,40,60,77,92,169,187].includes(n))await page.mouse.up();
      if(n===45)assert.equal(await slider.getAttribute('aria-valuetext'),'高');
      if(n===63)assert.equal(await slider.getAttribute('aria-valuetext'),'最大');
      if(n===81)assert.equal(await slider.getAttribute('aria-valuetext'),'超高');
      if(n===109)assert.equal(await infinity.getAttribute('aria-pressed'),'true');
      if(n===173)assert.equal(await infinity.getAttribute('aria-pressed'),'false');
      if(n===194)assert.equal(await slider.getAttribute('aria-valuetext'),'极高');
      if(n===213)await page.keyboard.press('Escape');
      await page.evaluate(ms=>window.seekFrame(ms),ms);
      if(preview&&!samples.has(n))continue;
      const {data}=await cdp.send('Page.captureScreenshot',{format:'png',clip,fromSurface:true,captureBeyondViewport:false,optimizeForSpeed:true});
      const png=Buffer.from(data,'base64');
      if(samples.has(n))fs.writeFileSync(path.join(output,'effort-frame-'+n+'.png'),png);
      if(encoder && !encoder.stdin.write(png))await once(encoder.stdin,'drain');
    }
    const animations=await page.evaluate(()=>Array.from(window.captureAnimations));
    assert.ok(animations.includes('cx-spark')&&animations.includes('left'));
    assert.equal(await picker.count(),0);
    assert.deepEqual(errors,[]);
    if(encoder){
      encoder.stdin.end();
      const [code]=await complete;
      assert.equal(code,0);
      fs.renameSync(out,result);
      console.log(result,fs.statSync(result).size,'bytes');
    }
    console.log('PASS',frames,'frames',fps,'fps',animations.join(','));
  } finally {
    if(encoder&&!encoder.stdin.destroyed)encoder.kill();
    await browser?.close();
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4});
  }
}
record().catch(error=>{console.error(error); process.exitCode=1;});
