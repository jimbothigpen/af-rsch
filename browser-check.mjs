import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdirSync, openSync } from 'node:fs';
const scratch = process.env.AF_RUN_SCRATCH;
const artifacts = `${scratch}/screenshots`;
mkdirSync(artifacts, { recursive: true });
const listener = createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const salt = randomBytes(16);
const password = randomBytes(24).toString('hex');
const passwordHash = ['scrypt',131072,8,1,salt.toString('base64'),scryptSync(password,salt,64,{N:131072,r:8,p:1,maxmem:2**28}).toString('base64')].join('$');
const env = { HOME: process.env.HOME, PATH: process.env.PATH, NODE_ENV: 'production', HOSTNAME: '127.0.0.1', DATA_DIR: `${scratch}/throwaway-data`, DB_BACKEND: 'sqlite', LOCAL_ADMIN_USERNAME: 'throwaway-admin', LOCAL_ADMIN_PASSWORD_HASH: passwordHash, AUTH_SESSION_SECRET: randomBytes(48).toString('hex'), APP_ENCRYPTION_KEY: randomBytes(32).toString('hex') };
const log = openSync(`${scratch}/server.log`, 'w');
const server = spawn('timeout', ['600','node','node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)], {env,stdio:['ignore',log,log],detached:true});
const base = `http://127.0.0.1:${port}`;
let browser;
const results = [];
try {
  for (let attempt=0;attempt<120;attempt++) {
    if (server.exitCode !== null) throw Error(`Server exited ${server.exitCode}`);
    try { const response=await fetch(`${base}/login`); if(response.ok) break; } catch {}
    if (attempt===119) throw Error('Server startup timed out');
    await new Promise(resolve=>setTimeout(resolve,500));
  }
  browser=await chromium.launch({headless:true});
  for (const theme of ['light','dark']) for (const width of [1440,390]) {
    const context=await browser.newContext({viewport:{width,height:1000},colorScheme:theme});
    await context.addInitScript(theme=>localStorage.setItem('af-theme',theme),theme);
    const page=await context.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push({type:'pageerror',message:e.message}));
    page.on('console',m=>{if(m.type()==='error') errors.push({type:'console',message:m.text()});});
    await page.goto(`${base}/login`,{waitUntil:'networkidle'});
    console.log(JSON.stringify({inspect:theme,width,inputs:await page.locator('input').evaluateAll(xs=>xs.map(x=>({type:x.type,name:x.name,placeholder:x.placeholder}))),buttons:await page.getByRole('button').allTextContents()}));
    await page.locator('input[type="text"],input[name="username"]').first().fill('throwaway-admin');
    await page.locator('input[type="password"]').fill('incorrect-throwaway-password');
    const wrongResponse=page.waitForResponse(r=>r.request().method()==='POST' && r.url().includes('/auth/'));
    await page.locator('button[type="submit"]').click();
    const wrong=await wrongResponse;
    await page.waitForTimeout(350);
    const errorText=await page.locator('body').innerText();
    const wrongPath=`${artifacts}/${theme}-${width}-wrong-password.png`;
    await page.screenshot({path:wrongPath,fullPage:true});
    results.push({theme,width,check:'wrong-password',status:wrong.status(),url:wrong.url(),errorText,screenshot:wrongPath,errors:errors.splice(0)});
    await page.locator('input[type="password"]').fill(password);
    const successResponse=page.waitForResponse(r=>r.request().method()==='POST' && r.url().includes('/auth/'));
    await page.locator('button[type="submit"]').click();
    const success=await successResponse;
    await page.waitForURL(url=>url.pathname!=='/login',{timeout:30000});
    await page.waitForLoadState('networkidle');
    const setup=await page.evaluate(async()=>{const r=await fetch('/api/config/setup-complete',{method:'POST'});return {status:r.status,text:await r.text()};});
    console.log(JSON.stringify({setup,theme,width}));
    await page.reload({waitUntil:'networkidle'});
    await page.waitForTimeout(1000);
    const loginPath=`${artifacts}/${theme}-${width}-sign-in.png`;
    await page.screenshot({path:loginPath,fullPage:true});
    results.push({theme,width,check:'sign-in',status:success.status(),landed:page.url(),screenshot:loginPath,errors:errors.splice(0)});
    for(const route of ['/','/library','/discover','/settings']) {
      const response=await page.goto(`${base}${route}`,{waitUntil:'networkidle'});
      await page.waitForTimeout(800);
      const screenshot=`${artifacts}/${theme}-${width}-${route==='/'?'home':route.slice(1)}.png`;
      await page.screenshot({path:screenshot,fullPage:true});
      results.push({theme,width,check:route,status:response.status(),url:page.url(),title:await page.title(),themeClass:await page.locator('html').getAttribute('data-theme'),horizontalOverflow:await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),text:(await page.locator('body').innerText()).slice(0,180),screenshot,errors:errors.splice(0)});
    }
    await context.close();
  }
} catch(error) { console.log(JSON.stringify({fatal:error.stack})); process.exitCode=1; }
finally {
  if(browser) await browser.close();
  try {process.kill(-server.pid,'SIGTERM');} catch {}
  await new Promise(resolve=>server.exitCode!==null?resolve():server.once('exit',resolve));
  console.log(JSON.stringify({base,results,serverStopped:server.exitCode!==null||server.signalCode!==null}));
}
