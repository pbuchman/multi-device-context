import { RuntimeConfigSchema } from '../../../packages/contracts/src/index.ts';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
export function validateOrigin(origin) {
 const parsed=new URL(origin);
 if(parsed.protocol!=='https:' || parsed.origin!==origin || parsed.username || parsed.password) throw new Error('MDC_APP_ORIGIN must be a canonical HTTPS origin');
 return origin;
}
export function validateConfig(value, origin) {
 const config=RuntimeConfigSchema.parse(value);
 if(config.appOrigin!==origin) throw new Error('Runtime app origin differs from trusted MDC_APP_ORIGIN');
 return config;
}
const escapeXml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');
export async function generateConfig({release=false,platform='android',environment=process.env,mobileRoot=new URL('../',import.meta.url)}={}) {
 if(platform!=='android' && platform!=='ios') throw new Error('Unsupported mobile platform');
 const fixture=environment.MDC_MOBILE_CONFIG_FIXTURE;
 const localNetwork=platform==='android' ? environment.MDC_ANDROID_LOCAL_NETWORK : undefined;
 if(localNetwork!==undefined && localNetwork!=='true' && localNetwork!=='false') throw new Error('MDC_ANDROID_LOCAL_NETWORK must be true or false');
 if(release && fixture) throw new Error('Release refuses fixture configuration');
 if(fixture && environment.CI!=='true') throw new Error('Fixture config is only allowed with CI=true');
 const origin=environment.MDC_APP_ORIGIN;
 if(!origin) throw new Error('Set MDC_APP_ORIGIN to the trusted HTTPS application origin');
 validateOrigin(origin);
 const response=fixture ? JSON.parse(await readFile(fixture,'utf8')) : await fetch(new URL('/api/config',origin),{redirect:'error',signal:AbortSignal.timeout(15000)}).then(r=>{if(!r.ok)throw new Error(`Config fetch failed: ${r.status}`);return r.json();});
 const config=validateConfig(response,origin);
 // The iPad bundle receives the validated public config after Vite builds.
 // Never write Android resources or the shared public fixture for this target.
 if(platform==='ios') return config;
 const mainDir=new URL('android/app/src/main/',mobileRoot);
 const localManifest=new URL('local-network-AndroidManifest.xml',mainDir);
 if (localNetwork === 'true') {
  const manifest=await readFile(new URL('AndroidManifest.xml',mainDir),'utf8');
  const permission='    <uses-permission android:name="android.permission.ACCESS_LOCAL_NETWORK" />\n';
  if (!manifest.includes('    <application')) throw new Error('Android manifest application is missing');
  await writeFile(localManifest,manifest.replace('    <application',`${permission}    <application`));
 } else {
  await rm(localManifest,{force:true});
 }
 const publicDir=new URL('../web/public/',mobileRoot); await mkdir(publicDir,{recursive:true});
 await writeFile(new URL('mobile-config.json',publicDir),JSON.stringify(config));
 const dir=new URL('res/values/',mainDir); await mkdir(dir,{recursive:true});
 const values={mdc_app_origin:origin,com_auth0_domain:config.auth0.domain,com_auth0_client_id:config.auth0.nativeClientId,mdc_audience:config.auth0.audience,mdc_connection:config.auth0.connection,mdc_fixture:fixture?'true':'false'};
 await writeFile(new URL('mobile_config.xml',dir),`<resources>\n${Object.entries(values).map(([k,v])=>`<string name="${k}" translatable="false">${escapeXml(v)}</string>`).join('\n')}\n<bool name="mdc_local_network">${localNetwork==='true'}</bool>\n</resources>\n`);
 return config;
}
if(process.argv[1]===fileURLToPath(import.meta.url)) await generateConfig({release:process.argv.includes('--release')});
export function mobileCsp(config) {
 return `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; media-src 'self' blob:; connect-src 'self' ${config.appOrigin} https://${config.auth0.domain} https://firestore.googleapis.com https://firebasestorage.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'`;
}

/** Auth, streaming and files are native. WKWebView only renders bundled assets. */
export function ipadCsp() {
 return "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; media-src 'self' blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'";
}
