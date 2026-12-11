import { createCapacitorConfig } from '../capacitor.config.js';
import { generateConfig, ipadCsp, mobileCsp } from './config.mjs';
import { spawnSync } from 'node:child_process';
import { readFile,writeFile, readdir, unlink, rm } from 'node:fs/promises';
const platform=process.argv.find(arg=>arg.startsWith('--platform='))?.slice('--platform='.length) ?? 'android';
const { webDir }=createCapacitorConfig(platform);
const output=webDir.split('/').at(-1);
const release = process.argv.includes('--release');
if (release && process.env.MDC_MOBILE_CONFIG_FIXTURE) throw new Error('Release refuses fixture configuration');
// The iPad uses trusted native bundle settings. Its renderer needs no remote config or origin.
const config = platform === 'ios' ? undefined : await generateConfig({platform,release});
const result=spawnSync('pnpm',['--filter','@mdc/web','exec','vite','build','--outDir',output],{stdio:'inherit',env:{...process.env,VITE_MDC_MOBILE:'true',VITE_MDC_APP_ORIGIN:config?.appOrigin ?? ''}});
if(result.status!==0) process.exit(result.status??1);
const dist=new URL(`../${webDir}/`,import.meta.url);
if (platform === 'ios') await rm(new URL('mobile-config.json', dist), { force: true });
const index=new URL('index.html',dist);
const html=await readFile(index,'utf8');
await writeFile(index,html.replace('<head>',`<head><meta http-equiv="Content-Security-Policy" content="${platform === 'ios' ? ipadCsp() : mobileCsp(config)}" />`));
for(const name of await readdir(new URL('assets/',dist))) if(name.endsWith('.map')) await unlink(new URL('assets/'+name,dist));
