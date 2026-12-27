// Render the original SmartRouter desktop marks from vector paths with our pinned Chromium.
const { existsSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { resolve, join } = require('node:path');
const root=resolve(__dirname,'..');
const sizes=[16,20,24,32,40,48,64,96,128,256];

function icon(manager) {
  const tile=manager?['#36393E','#13161A']:['#FFFFFF','#F1F3F6'];
  const cloud=manager?['#FFFFFF','#DCDFE6']:['#35393F','#0C0D10'];
  const ink=manager?'#1D2129':'#FFFFFF';
  const mark=manager?
    `<g fill="${ink}"><rect x="178" y="218" rx="14" width="156" height="38"/>
       <rect x="178" y="276" rx="14" width="156" height="38"/></g>
       <g fill="#8BE5C2"><circle cx="208" cy="237" r="9"/><circle cx="208" cy="295" r="9"/></g>`:
    `<g fill="none" stroke="${ink}" stroke-linecap="round" stroke-linejoin="round" stroke-width="30">
      <path d="M183 222 L227 265 L183 308"/><path d="M269 308 H329"/></g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2=".2" y2="1"><stop stop-color="${tile[0]}"/><stop offset="1" stop-color="${tile[1]}"/></linearGradient>
      <linearGradient id="cloud" x1="0" y1="0" x2=".35" y2="1"><stop stop-color="${cloud[0]}"/><stop offset="1" stop-color="${cloud[1]}"/></linearGradient>
      <filter id="soft" width="140%" height="140%" x="-20%" y="-20%"><feDropShadow dx="0" dy="5" stdDeviation="6" flood-color="#101619" flood-opacity=".21"/></filter>
    </defs>
    <rect x="22" y="19" width="468" height="468" rx="114" fill="url(#bg)" stroke="${manager?'#494C52':'#DBDEE3'}" stroke-width="2" filter="url(#soft)"/>
    <path fill="url(#cloud)" d="M164 369 C114 369 79 333 79 284 C79 242 107 210 147 201 C162 147 202 114 257 114 C319 114 363 158 370 213 C409 221 433 251 433 291 C433 335 398 369 351 369 Z"/>
    ${mark}
  </svg>`;
}

function ico(images) {
  const header=Buffer.alloc(6+16*images.length);
  header.writeUInt16LE(1,2);
  header.writeUInt16LE(images.length,4);
  let offset=header.length;
  images.forEach((img,i)=>{
    const start=6+16*i;
    header[start]=header[start+1]=sizes[i]%256;
    header.writeUInt16LE(1,start+4);
    header.writeUInt16LE(32,start+6);
    header.writeUInt32LE(img.length,start+8);
    header.writeUInt32LE(offset,start+12);
    offset+=img.length;
  });
  return Buffer.concat([header,...images]);
}

async function rasterize(svg, sizes) {
  const bitmap = new Image();
  bitmap.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
  await bitmap.decode();
  const canvas=document.createElement('canvas');
  const ctx=canvas.getContext('2d');
  return sizes.map(size=>{
    canvas.width=canvas.height=size;
    ctx.imageSmoothingEnabled=true;
    ctx.imageSmoothingQuality='high';
    ctx.drawImage(bitmap,0,0,size,size);
    return canvas.toDataURL('image/png').split(',')[1];
  });
}

if (!process.versions.electron) {
  const profile=mkdtempSync(join(root,'.cf-icon-'));
  const env={...process.env,TEMP:profile,TMP:profile};
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const child=spawnSync(require('electron'),['--user-data-dir='+profile,'--disable-gpu','--disable-background-networking',__filename],
      {cwd:root,timeout:90000,env,stdio:'inherit'});
    if(child.error) throw child.error;
    process.exitCode=child.status ?? 1;
  } finally { rmSync(profile,{recursive:true,force:true,maxRetries:8}); }
} else {
  const {app,BrowserWindow} = require('electron');
  if (!app.commandLine.hasSwitch('user-data-dir')) throw new Error('Run with node tools/make-icons.cjs');
  app.whenReady().then(async()=>{
    const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true}});
    await win.loadURL('about:blank');
    for(const target of ['client','manager']) {
      const svg=icon(target==='manager');
      const data=await win.webContents.executeJavaScript('('+rasterize.toString()+')('+JSON.stringify(svg)+','+JSON.stringify([...sizes,512])+')');
      const images=data.map(raw=>Buffer.from(raw,'base64'));
      const dir=join(root,'apps',target,'resources');
      if(!existsSync(dir))throw new Error(dir);
      writeFileSync(join(dir,'icon.png'),images.pop());
      writeFileSync(join(dir,'icon.ico'),ico(images));
      console.log('Rendered Windows icons for '+target);
    }
    win.destroy();
    app.quit();
  }).catch(err=>{console.error(err);app.exit(1);});
}
