import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../scripts/config.mjs';
const config={appOrigin:'https://mdc.example.com',auth0:{domain:'example.auth0.com',audience:'api',webClientId:'web',nativeClientId:'native',connection:'google-oauth2'},firebase:{apiKey:'public',authDomain:'example.firebaseapp.com',projectId:'example',storageBucket:'example.appspot.com'},limits:{maxTextBytes:262144,maxAttachmentBytes:104857600},bridgeVersion:1};
test('accepts exact trusted runtime configuration',()=>assert.deepEqual(validateConfig(config,config.appOrigin),config));
test('rejects mismatched origins and unsafe native auth domains',()=>{assert.throws(()=>validateConfig(config,'https://other.example'));assert.throws(()=>validateConfig({...config,auth0:{...config.auth0,domain:'evil.com/path'}},config.appOrigin));});
test('rejects drift and extra runtime configuration fields',()=>{assert.throws(()=>validateConfig({...config,extra:true},config.appOrigin));assert.throws(()=>validateConfig({...config,limits:{...config.limits,maxTextBytes:99}},config.appOrigin));});
test('bundled CSP pins network destinations and disallows remote scripts',async()=>{
 const {mobileCsp}=await import('../scripts/config.mjs');const csp=mobileCsp(config);
 assert.match(csp,/script-src 'self'/);assert.match(csp,/connect-src 'self' https:\/\/mdc.example.com/);assert.ok(!csp.includes('https:;'));assert.match(csp,/object-src 'none'/);
});
test('release refuses a fixture before fetching or writing config',async()=>{
 const {generateConfig}=await import('../scripts/config.mjs');const previous=process.env.MDC_MOBILE_CONFIG_FIXTURE;
 process.env.MDC_MOBILE_CONFIG_FIXTURE='explicit-fixture.json';
 try {await assert.rejects(generateConfig({release:true}),/Release refuses fixture/);}finally{if(previous===undefined)delete process.env.MDC_MOBILE_CONFIG_FIXTURE;else process.env.MDC_MOBILE_CONFIG_FIXTURE=previous;}
});
test('rejects noncanonical or insecure origins before fetching',async()=>{
 const {validateOrigin}=await import('../scripts/config.mjs');
 for(const value of ['http://mdc.example.com','https://user:password@mdc.example.com','https://mdc.example.com/path','https://mdc.example.com/','https://mdc.example.com?x=1'])assert.throws(()=>validateOrigin(value));
 assert.equal(validateOrigin(config.appOrigin),config.appOrigin);
});
test('fixture config is explicitly restricted to CI',async()=>{
 const {generateConfig}=await import('../scripts/config.mjs');const oldFixture=process.env.MDC_MOBILE_CONFIG_FIXTURE;const oldCI=process.env.CI;
 process.env.MDC_MOBILE_CONFIG_FIXTURE='fixture.json';delete process.env.CI;
 try {await assert.rejects(generateConfig(),/only allowed with CI=true/);}finally{if(oldFixture===undefined)delete process.env.MDC_MOBILE_CONFIG_FIXTURE;else process.env.MDC_MOBILE_CONFIG_FIXTURE=oldFixture;if(oldCI===undefined)delete process.env.CI;else process.env.CI=oldCI;}
});

test('bundled Android audio playback permits local Blob URLs', async () => {
 const { mobileCsp } = await import('../scripts/config.mjs');
 assert.equal(mobileCsp(config).split('; ').find(directive => directive.startsWith('media-src')), "media-src 'self' blob:");
});

test('iPad fixture validates without consuming or changing Android-exclusive configuration', async (t) => {
 const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises');
 const { tmpdir } = await import('node:os');
 const { join } = await import('node:path');
 const { pathToFileURL } = await import('node:url');
 const { generateConfig } = await import('../scripts/config.mjs');
 const root=await mkdtemp(join(tmpdir(),'mdc-mobile-config-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const path=join(root,'apps','mobile','android','app','src','main');
 await mkdir(join(path,'res','values'),{recursive:true});
 const sentinel=join(path,'res','values','mobile_config.xml');
 await writeFile(sentinel,'android-sentinel');
 const fixturePath=join(root,'fixture.json');
 await writeFile(fixturePath,JSON.stringify(config));
 const environment={CI:'true',MDC_APP_ORIGIN:config.appOrigin,MDC_MOBILE_CONFIG_FIXTURE:fixturePath,MDC_ANDROID_LOCAL_NETWORK:'invalid-android-flag'};
 const options={environment,mobileRoot:pathToFileURL(join(root,'apps','mobile')+'/')};
 assert.deepEqual(await generateConfig({...options,platform:'ios'}),config);
 assert.equal(await readFile(sentinel,'utf8'),'android-sentinel');
 await assert.rejects(readFile(join(path,'local-network-AndroidManifest.xml')),{code:'ENOENT'});
 await assert.rejects(readFile(join(root,'apps','web','public','mobile-config.json')),{code:'ENOENT'});
 await assert.rejects(generateConfig({...options,platform:'android'}),/MDC_ANDROID_LOCAL_NETWORK must be true or false/);
 await assert.rejects(generateConfig({...options,release:true,platform:'ios'}),/Release refuses fixture/);
 await assert.rejects(generateConfig({...options,platform:'unknown'}),/Unsupported mobile platform/);
});

test('Capacitor iPad project uses its own bundled origin, identity and assets', async () => {
 const { createCapacitorConfig }=await import('../capacitor.config.js');
 const android=JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../capacitor.config.json',import.meta.url),'utf8'));
 assert.deepEqual(createCapacitorConfig('android'),android);
 const ios=createCapacitorConfig('ios');
 assert.equal(ios.appId,'com.multidevicecontext.ipad');
 assert.equal(ios.webDir,'../web/dist-ipad');
 assert.deepEqual(ios.server,{hostname:'localhost',iosScheme:'capacitor'});
 assert.equal(ios.ios?.path,undefined);
 assert.throws(()=>createCapacitorConfig('web'),/Unsupported mobile platform/);
});

test('Capacitor CLI selects its explicit platform regardless of inherited build variables', async () => {
 const { spawnSync } = await import('node:child_process');
 const configPath = new URL('../capacitor.config.js', import.meta.url).href;
 for (const [platform, expected, dir, poison] of [
  ['android','com.multidevicecontext.mobile','../web/dist-mobile','ios'],
  ['ios','com.multidevicecontext.ipad','../web/dist-ipad','android'],
 ]) {
  const source = `process.argv = ['node', 'cap', 'sync', '${platform}']; const config = (await import('${configPath}')).default; console.log(config.appId, config.webDir);`;
  const child = spawnSync(process.execPath,['--input-type=module','-e',source],{encoding:'utf8',env:{...process.env,MDC_CAPACITOR_PLATFORM:poison}});
  assert.equal(child.status,0,child.stderr);
  assert.equal(child.stdout.trim(),`${expected} ${dir}`);
 }
});
