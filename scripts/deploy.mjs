import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const account = '990cd3c99eee0081b454bbcc43d23a9d';
const name = 'catholic-readings-api';
const base = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${name}`;
const credentials = JSON.parse(await fs.readFile(path.join(os.homedir(), 'Library/Preferences/cloudflare/config/default.json'), 'utf8'));
const token = process.env.CLOUDFLARE_API_TOKEN || credentials.oauth_token;
async function api(suffix, init = {}) {
  const response = await fetch(base + suffix, {...init, headers: { Authorization: `Bearer ${token}`, ...init.headers }});
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(JSON.stringify({status:response.status,errors:data.errors}));
  return data;
}
const settings = await api('/settings');
const deployments = await api('/deployments');
const schedules = await api('/schedules');
const current = settings.result;
if (current.bindings.length !== 2 || !current.bindings.some(b => b.name === 'API_KEYS' && b.type === 'secret_text') || !current.bindings.some(b => b.name === 'READINGS_DB' && b.type === 'd1' && (b.id || b.database_id) === '5f03751a-b1d8-45e2-885b-4b82d65385f7')) throw new Error('Unexpected remote bindings; review before deployment');
const metadata = {
  main_module: 'index.js',
  compatibility_date: current.compatibility_date,
  compatibility_flags: current.compatibility_flags,
  bindings: current.bindings.map(({name}) => ({name,type:'inherit'})),
  observability: current.observability,
  logpush: current.logpush,
  tags: current.tags,
  tail_consumers: current.tail_consumers,
  usage_model: current.usage_model
};
const code = await fs.readFile('dist/index.js');
const summary = {worker:name,account,metadata,bytes:code.length,sha256:createHash('sha256').update(code).digest('hex'),previousDeployment:deployments.result.deployments[0]};
if (!process.argv.includes('--deploy')) { console.log(JSON.stringify(summary,null,2)); process.exit(0); }
const directory = `recovered/deployment-${new Date().toISOString().replaceAll(':','-')}`;
await fs.mkdir(directory,{recursive:true});
for (const [file,data] of Object.entries({settings,deployments,schedules,summary})) await fs.writeFile(`${directory}/${file}.json`,JSON.stringify(data,null,2)+'\n');
const previous = await fetch(base,{headers:{Authorization:`Bearer ${token}`}});
if (!previous.ok) throw new Error(`Could not back up code: ${previous.status}`);
await fs.writeFile(`${directory}/previous-code.bin`,Buffer.from(await previous.arrayBuffer()));
await fs.writeFile(`${directory}/previous-content-type.txt`,previous.headers.get('content-type'));
const form = new FormData();
form.set('metadata',new Blob([JSON.stringify(metadata)],{type:'application/json'}),'metadata.json');
form.set('index.js',new Blob([code],{type:'application/javascript+module'}),'index.js');
const result = await api('',{method:'PUT',body:form});
await fs.writeFile(`${directory}/result.json`,JSON.stringify(result,null,2)+'\n');
const after = await api('/settings');
const afterSchedules = await api('/schedules');
const afterDeployments = await api('/deployments');
for (const [file,data] of Object.entries({'after-settings':after,'after-schedules':afterSchedules,'after-deployments':afterDeployments})) await fs.writeFile(`${directory}/${file}.json`,JSON.stringify(data,null,2)+'\n');
if (JSON.stringify(after.result.bindings) !== JSON.stringify(current.bindings)) throw new Error('Deployment completed but binding metadata changed; inspect saved settings');
if (JSON.stringify(afterSchedules.result) !== JSON.stringify(schedules.result)) throw new Error('Deployment completed but schedule changed; inspect saved settings');
console.log(JSON.stringify({deployed:true,worker:name,version:afterDeployments.result.deployments[0],backup:directory},null,2));
