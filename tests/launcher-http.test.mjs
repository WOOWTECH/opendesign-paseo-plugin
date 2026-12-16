import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {standaloneConfig,verifyBundledInstallation,createStandaloneApp} from '../host/standalone.mjs';
import {connectionTarget} from '../src/client-targets.mjs';

const root=path.resolve(import.meta.dirname,'..');
const origin='https://od.example.test';
const pairUrl=target=>{
 const profile=connectionTarget(target);
 const offer={v:2,serverId:'server-fixture',daemonPublicKeyB64:'public-key-fixture',relay:{endpoint:profile.relayEndpoint,useTls:true},...(profile.protectedRelay?{minimumSecurityMode:'protected'}:{})};
 return `${profile.appUrl}/#offer=${Buffer.from(JSON.stringify(offer)).toString('base64url')}`;
};
async function harness(t,{autoEnable=true}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'od-launcher-'));
 const bundledPlugin=path.join(dir,'woow-paseo');fs.mkdirSync(bundledPlugin);
 for(const name of ['open-design.json','SKILL.md'])fs.copyFileSync(path.join(root,'launcher',name),path.join(bundledPlugin,name));
 const calls=[];let desired=false,target='paseo';
 const manager={status:async()=>({phase:desired?'running':'disabled',desiredEnabled:desired,connectionTarget:target,activeTarget:target,targetPending:false}),
  enable:async()=>{desired=true;calls.push('enable');},disable:async()=>{desired=false;calls.push('disable');},
  restore:async()=>{calls.push('restore');},shutdown:async()=>{},cancelPending(){},cancelQueuedOperations(){},
  models:async provider=>({provider,models:[{id:'available'}]}),configureTarget:async value=>{calls.push({target:value});target=value;return {connectionTarget:value,activeTarget:value,targetPending:false};},
  pair:async value=>{calls.push({pair:value});return {url:pairUrl(value)};},ensureOnboarding:async()=>({url:'/projects/p/conversations/c'})};
 const config={dataDir:dir,home:dir,packageRoot:root,bundledPlugin,nativePort:7457,origin,autoEnableOnStart:autoEnable};
 const {app,bridge}=createStandaloneApp(config,{manager,nativeRequest:async()=>({servers:[]})});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const base='http://127.0.0.1:'+server.address().port;
 t.after(async()=>{await bridge.shutdown();server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});
 return {config,bridge,calls,base,manager,dir,post:body=>fetch(base+'/api/paseo-bridge',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)})};
}

test('configuration requires explicit tenant paths and HTTPS origin',()=>{
 const good={HOME:'/home/example',OPENDESIGN_PASEO_DATA_DIR:'/data/example',OPENDESIGN_PASEO_BUNDLED_PLUGIN:'/app/plugins/woow-paseo',OPENDESIGN_PASEO_ORIGIN:origin};
 assert.equal(standaloneConfig(good).listenPort,7460);
 for(const change of [{HOME:'relative'},{OPENDESIGN_PASEO_DATA_DIR:undefined},{OPENDESIGN_PASEO_ORIGIN:'http://example.test'},{OPENDESIGN_PASEO_ORIGIN:origin+'/wrong'},{OPENDESIGN_PASEO_PORT:'80'}])assert.throws(()=>standaloneConfig({...good,...change}));
});
test('native launch URL serves actual setup with private headers and safe assets',async t=>{
 const h=await harness(t);
 for(const route of ['/paseo/setup','/paseo/setup/']){
  const r=await fetch(h.base+route);assert.equal(r.status,200);assert.match(await r.text(),/Agent Connect/);assert.match(r.headers.get('cache-control'),/no-store/);assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);
 }
 assert.equal((await fetch(h.base+'/paseo/assets/setup.js')).status,200);
 assert.equal((await fetch(h.base+'/paseo/assets/%2e%2e%2fpackage.json')).status,404);
 assert.equal((await (await fetch(h.base+'/api/paseo-bridge')).json()).pluginInstalled,true);
});
test('target and pair actions use fixed profiles and reject invalid targets before manager',async t=>{
 const h=await harness(t);
 for(const target of ['paseo','woowtech','apporo']){
  const configured=await h.post({action:'target',target});assert.equal(configured.status,200);
  assert.equal((await configured.json()).connectionTarget,target);
  const paired=await h.post({action:'pair',target});assert.equal(paired.status,200);
  assert.deepEqual(await paired.json(),{url:pairUrl(target),target});
 }
 const before=h.calls.length;
 for(const body of [{action:'target',target:'unknown'},{action:'pair',target:'https://smart.woowtech.io'}])assert.equal((await h.post(body)).status,400);
 assert.equal(h.calls.length,before);
 const legacy=await h.post({action:'pair'});assert.equal(legacy.status,200);
 assert.deepEqual(await legacy.json(),{url:pairUrl('paseo'),target:'paseo'});
});
test('modified or symlinked launcher cannot authorize a service',async t=>{
 const h=await harness(t);const manifest=path.join(h.config.bundledPlugin,'open-design.json');
 fs.appendFileSync(manifest,' ');assert.equal(verifyBundledInstallation(h.config.bundledPlugin),false);
 assert.throws(()=>createStandaloneApp(h.config),{code:'CONFIG_PLUGIN_NOT_INSTALLED'});
 fs.unlinkSync(manifest);fs.symlinkSync(path.join(root,'launcher/open-design.json'),manifest);
 assert.equal(verifyBundledInstallation(h.config.bundledPlugin),false);
});
test('cross-site, malformed and oversized mutations fail before manager calls',async t=>{
 const h=await harness(t);
 for(const [headers,body,status] of [[{Origin:'https://evil.test'},'{}',403],[{'Sec-Fetch-Site':'cross-site'},'{}',403],[{},'{',400],[{},'x'.repeat(17000),413]]){
  const r=await fetch(h.base+'/api/paseo-bridge',{method:'POST',headers:{'Content-Type':'application/json',...headers},body});assert.equal(r.status,status);
 }
 assert.deepEqual(h.calls,[]);
});
test('first boot enables once; explicit stop survives bridge restart',async t=>{
 const h=await harness(t);await h.bridge.start();assert.equal(h.calls.filter(x=>x==='enable').length,1);
 assert.equal((await h.post({action:'disable'})).status,202);
 for(let n=0;n<100&&!h.calls.includes('disable');n++)await new Promise(r=>setTimeout(r,5));
 assert.equal((await h.manager.status()).desiredEnabled,false);await h.bridge.shutdown();
 const second=createStandaloneApp(h.config,{manager:h.manager,nativeRequest:async()=>({servers:[]})});
 t.after(()=>second.bridge.shutdown());await second.bridge.start();
 assert.equal(h.calls.filter(x=>x==='enable').length,1);assert.ok(h.calls.includes('restore'));
});

test('protected CLI login reaches the tenant executable, finishes and preserves existing settings without starting Paseo', async t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-cli-login-'));
 const bin = path.join(dir, 'bin');
 fs.mkdirSync(bin);
 t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
 // Test executables use a disposable HOME. No vendor network or host provider configuration.
 const writeCli = (name, source) => fs.writeFileSync(path.join(bin, name),
  '#!' + process.execPath + '\nconst fs = require("node:fs");\n' + source, {mode:0o700});
 writeCli('claude', `
   if (process.argv.slice(2).join(" ") !== "auth login") process.exit(9);
   console.log("https://claude.com/cai/oauth/authorize?state=FIXTURE");
   process.stdin.once("data", chunk => {
     if (String(chunk) !== "DEMO#FIXTURE\\n") process.exit(8);
     fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR + "/.credentials.json", "synthetic", {flag:"wx"});
     process.exit(0);
   });
 `);
 writeCli('codex', `
   if (process.argv.slice(2).join(" ") !== "login --device-auth") process.exit(9);
   console.error("https://auth.openai.com/codex/device\\nTEST-ONLY");
   setInterval(() => {
     if (fs.existsSync(process.env.HOME + "/accepted")) {
       fs.writeFileSync(process.env.CODEX_HOME + "/auth.json", "synthetic", {flag:"wx"});
       process.exit(0);
     }
   }, 25);
 `);
 const options = {dataDir:dir, home:dir, packageRoot:root, bundledPlugin:path.join(root,'launcher'),
  nativePort:7457, origin, env:{PATH:bin}};
 const {app,bridge} = createStandaloneApp(options,{nativeRequest:async()=>({servers:[]})});
 const server = app.listen(0,'127.0.0.1');
 await new Promise(resolve => server.once('listening',resolve));
 t.after(async()=>{await bridge.shutdown();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/paseo-bridge';
 async function login(provider, step, extra={}, expected=200) {
  const response = await fetch(endpoint, {method:'POST', headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({action:'login',provider,step,...extra})});
  assert.equal(response.status, expected);
  assert.match(response.headers.get('cache-control'),/no-store/);
  return response.json();
 }
 for (const provider of ['claude','codex']) {
  const start = await login(provider, 'start');
  assert.equal(start.phase, 'awaiting_authorization');
  assert.doesNotMatch(await (await fetch(endpoint)).text(), /FIXTURE|TEST-ONLY|authorizationUrl|deviceCode/);
  if (provider === 'claude') {
   assert.equal(start.requiresCode, true);
   const complete = await login(provider, 'complete', {code:'DEMO#FIXTURE'});
   assert.doesNotMatch(JSON.stringify(complete), /FIXTURE/);
  } else {
   assert.equal(start.deviceCode, 'TEST-ONLY');
   await login(provider, 'complete', {code:'TEST-ONLY'}, 400);
   fs.writeFileSync(path.join(dir,'accepted'), '');
  }
  let status;
  for (let n=0; n<60; n++) {
   status = await login(provider, 'status');
   if (status.phase === 'authorization_completed') break;
   await new Promise(resolve=>setTimeout(resolve, 25));
  }
  assert.equal(status.phase, 'authorization_completed');
  assert.doesNotMatch(JSON.stringify(status), /FIXTURE|TEST-ONLY|authorizationUrl|deviceCode|synthetic/);
  assert.equal((await login(provider, 'start')).phase, 'credential_present');
  if (provider === 'codex') fs.unlinkSync(path.join(dir,'accepted'));
  const target = path.join(dir,provider==='claude'?'.claude/.credentials.json':'.codex/auth.json');
  // Changing the file after the first prompt invalidates the confirmation.
  fs.writeFileSync(target,'another synthetic account');
  assert.equal((await login(provider,'start',{confirmReauth:true})).phase,'credential_present');
  assert.equal((await login(provider,'start',{confirmReauth:true})).phase,'awaiting_authorization');
  assert.equal((await login(provider,'cancel')).phase,'cancelled');
  assert.equal(fs.readFileSync(target,'utf8'),'another synthetic account');
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal((await login(provider,'start',{confirmReauth:true})).phase,'credential_present');
 }
});
