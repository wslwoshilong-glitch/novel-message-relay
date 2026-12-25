import {existsSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
const end=Date.now()+900000;
const account=new URL('runtime/sheets-account.dpapi',import.meta.url);
while(!existsSync(account)&&Date.now()<end)await sleep(2500);
if(existsSync(account)){
  await sleep(500);
  await import('./sheets-bind.mjs');
}
