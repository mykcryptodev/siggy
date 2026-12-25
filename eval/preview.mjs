// Prints the exact Telegram message for the example, without sending it.
import fs from 'node:fs';import {formatNotificationMessage} from '../dist/src/notifier/templates.js';
const c=JSON.parse(fs.readFileSync('eval/data/cases.json')).find(x=>!x.txHash);const t=JSON.parse(fs.readFileSync('eval/data/runs/'+(process.argv[2]??'g8-1')+'.json'))[0].text;
for(const n of['pending','executed']){const m=await formatNotificationMessage({tx:{safeAddress:c.safe,chainId:8453,safeTxHash:c.hash,nonce:54,toAddress:c.to,valueWei:'0',decodedSummary:null,confirmationCount:1,requiredConfirmations:2,rawPayload:{confirmations:[{owner:'0x06b0A2C6beeA3fd215D47324DD49E1ee3a4a9F25'}]},onChainHash:n==='executed'?'0xabc':null},safeAddress:c.safe,chainId:8453,label:'mykclawd',notificationType:n,explanation:t});console.log(m.length,'chars\n'+(n==='pending'?m:m.slice(-260)));}
process.exit(0);
