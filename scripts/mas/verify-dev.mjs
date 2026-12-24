import { readFile, writeFile, access, readdir, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {pluginCodeDigests} from './stage-runtime.mjs';
import {statFile} from '@electron/asar';
import {verifyBundlePermissions} from './permissions.mjs';
import {verifyNestedApplications,verifyOfficeResourceBundle} from './resource-bundles.mjs';

function readSignedEntitlements(targetPath){
 const xml=execFileSync('/usr/bin/codesign',['-d','--entitlements',':-',targetPath],{encoding:'utf8',stdio:['pipe','pipe','pipe']});
 return JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-','-'],{input:xml,encoding:'utf8'}));
}

export async function verifyMasHelperEntitlements(appPath,readEntitlements=readSignedEntitlements){
 const frameworksDir=path.resolve(appPath,'Contents/Frameworks');
 const entries=await readdir(frameworksDir,{withFileTypes:true});
 const helpers=[];
 for(const entry of entries){
  if(!entry.isDirectory()||!entry.name.endsWith('.app'))continue;
  const helperPath=path.join(frameworksDir,entry.name);
  const entitlements=await readEntitlements(helperPath);
  if(entitlements?.['com.apple.security.app-sandbox']!==true){
   throw new Error(`MAS Helper ${entry.name} missing com.apple.security.app-sandbox`);
  }
  if(entitlements?.['com.apple.security.inherit']!==true){
   throw new Error(`MAS Helper ${entry.name} missing com.apple.security.inherit`);
  }
  helpers.push(entry.name);
 }
 if(helpers.length===0){
  throw new Error('MAS signed app is missing Helper bundles in Contents/Frameworks');
 }
 return helpers;
}

async function main(){
 const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
 const [app,output]=process.argv.slice(2);
 if(!app||!output)throw new Error('Usage: verify:mas <app> <report.json>');
 const nestedApplicationsVerified=await verifyNestedApplications(app);
 await verifyBundlePermissions(app);
 execFileSync(process.execPath,[path.join(root,'scripts/mas/verify-probe.mjs'),app,output],{stdio:'inherit'});
 const resources=path.resolve(app,'Contents/Resources');
 await access(path.join(resources,'app.asar'));
 for(const file of ['preload.cjs','call-preload.cjs','harness-process-lifetime.js']) await access(path.join(resources,'app.asar.unpacked/dist',file));
 const infoPlist=JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-',path.join(path.resolve(app),'Contents/Info.plist')],{encoding:'utf8'}));
 for(const key of ['NSCameraUsageDescription','NSMicrophoneUsageDescription']){
  if(typeof infoPlist[key]!=='string'||infoPlist[key].trim()==='')throw new Error(`MAS app missing non-empty ${key}`);
 }
 for(const entry of await readdir(path.resolve(app),{recursive:true,withFileTypes:true})){
  if(entry.isSymbolicLink()){const target=await realpath(path.join(entry.parentPath,entry.name));if(!target.startsWith(path.resolve(app)+path.sep))throw new Error(`External bundle symlink: ${target}`);}
 }
 for(const name of ['semver','electron-updater','ali-oss','koffi']) if(statFile(path.join(resources,'app.asar'),'node_modules/'+name,false).link) throw new Error(`MAS dependency must be materialized: ${name}`);
 const marker=JSON.parse(await readFile(path.join(resources,'jiwo-mas.json'),'utf8'));
 if(marker.distribution!=='mas'||marker.policyRevision!==2)throw new Error('MAS policy marker missing');
 const report=JSON.parse(await readFile(output,'utf8'));
 for(const key of ['com.apple.security.device.audio-input','com.apple.security.device.camera']){
  if(report.entitlements?.[key]!==true)throw new Error(`MAS signed app missing entitlement ${key}`);
 }
 const masHelpersVerified=await verifyMasHelperEntitlements(app);
 const frozen=JSON.parse(await readFile(path.join(resources,'frozen.json'),'utf8'));
 if(frozen.channel.version!==report.version||String(frozen.channel.versionCode)!==String(report.versionCode))throw new Error('MAS version mismatch');
 report.purpose='full-client-development-sample';report.layout='asar';report.restrictions=[];
 const unpacked=path.join(resources,'app.asar.unpacked');
 const addon=(await readdir(unpacked,{recursive:true})).find(p=>p.endsWith('/arkme_notification_permission.node'));
 if(!addon)throw new Error('Notification native dependency missing');
 const nativeArch=execFileSync('/usr/bin/lipo',['-archs',path.join(unpacked,addon)],{encoding:'utf8'}).trim();
 if(!nativeArch.includes('arm64')||!nativeArch.includes('x86_64'))throw new Error('Notification dependency is not Universal');
 report.notificationNativeArchitectures=nativeArch;
 for(const arch of ['arm64','x64']){
  const dir=path.join(resources,'embedded',arch);
  const policy=JSON.parse(await readFile(path.join(dir,'mas-policy.json'),'utf8'));
  if(policy.credentialServicePrefix!=='com.senqisi.dsh-arkme.mas')throw new Error('MAS credentials must be isolated');
  if(policy.revision!==2||policy.pluginCodeUnmodified!==true)throw new Error('MAS host policy metadata invalid');
  const pluginRoot=path.join(dir,frozen.manifests[arch].artifacts.requiredPlugin.target);
  if(JSON.stringify(await pluginCodeDigests(pluginRoot))!==JSON.stringify(policy.files))throw new Error('MAS plugin code hashes changed');
  const officeResources=await verifyOfficeResourceBundle(dir,arch,policy.resourceBundleNormalization);
  report.restrictions.push({arch,officeResources,pluginCodeHashesVerified:true,pluginCodeUnmodified:true});
 }
 report.nestedApplicationsVerified=nestedApplicationsVerified;
 report.masHelpersVerified=masHelpersVerified;
 report.websiteBuildModified=false;
 await writeFile(output,JSON.stringify(report,null,2));
 console.log('MAS full client signature and embedded host policy contract verified');
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 await main();
}
