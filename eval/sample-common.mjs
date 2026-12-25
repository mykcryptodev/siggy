// Adds everyday transactions (transfers, approvals) and signer/module/guard changes, again from random Safes.
import fs from 'node:fs'; import { decodeFunctionData, parseAbi, keccak256, toBytes } from 'viem';
const T=process.env.THIRDWEB_RPC_URL; const RPC={8453:T,1:T.replace(/\/\/[^./]+\./,'//1.')};
const rpc=async(c,m,p)=>{for(let i=0;i<4;i++){try{const j=await fetch(RPC[c],{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:1,jsonrpc:'2.0',method:m,params:p}),signal:AbortSignal.timeout(30000)}).then(r=>r.json());if(j.result!==undefined)return j.result;}catch{}await new Promise(r=>setTimeout(r,800*(i+1)));}return null;};
const t=s=>keccak256(toBytes(s)); const abi=parseAbi(['function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)']);
let seed=777; const rnd=()=>{seed=(seed*1103515245+12345)%2147483648;return seed/2147483648;};
const have=JSON.parse(fs.readFileSync('eval/data/cases.json')); const safes=new Set(have.map(c=>c.safe.toLowerCase())); const got={};
const want={addOwner:['AddedOwner(address)',4],removeOwner:['RemovedOwner(address)',2],threshold:['ChangedThreshold(uint256)',2],enableModule:['EnabledModule(address)',4],disableModule:['DisabledModule(address)',2],guard:['ChangedGuard(address)',2],transfer:[null,6],approve:[null,4],native:[null,4]};
const sel={transfer:'0xa9059cbb',approve:'0x095ea7b3'};
const add=async(kind,chain,l)=>{if((got[kind]??[]).length>=want[kind][1])return;const tx=await rpc(chain,'eth_getTransactionByHash',[l.transactionHash]);if(!tx||!tx.input.startsWith('0x6a761202')||safes.has(tx.to.toLowerCase()))return;
  const [to,value,data,operation]=decodeFunctionData({abi,data:tx.input}).args;if(want[kind][0]&&l.address.toLowerCase()!==tx.to.toLowerCase())return;if(sel[kind]&&!data.startsWith(sel[kind]))return;if(kind==='native'&&(data!=='0x'||value===0n))return;
  const r=await rpc(chain,'eth_getTransactionReceipt',[tx.hash]);const ok=r?.logs.find(x=>x.address===tx.to&&x.topics[0]===t('ExecutionSuccess(bytes32,uint256)'));if(!ok)return;if((got[kind]??[]).length>=want[kind][1])return;
  safes.add(tx.to.toLowerCase());(got[kind]??=[]).push({chain,safe:tx.to,hash:ok.topics[1]??ok.data.slice(0,66),txHash:tx.hash,block:Number(tx.blockNumber),to,value:value.toString(),data,operation,kind});};
for(let round=0;round<24;round++){const chain=round%3===2?1:8453;const head=Number(await rpc(chain,'eth_blockNumber',[]));const span=chain===1?800:4000;const s=head-1000-Math.floor(rnd()*(chain===1?250000:14e6));
  const cfg=Object.entries(want).filter(([k,[e]])=>e&&(got[k]??[]).length<want[k][1]);
  if(cfg.length){const logs=await rpc(chain,'eth_getLogs',[{topics:[cfg.map(([,[e]])=>t(e))],fromBlock:'0x'+s.toString(16),toBlock:'0x'+(s+span).toString(16)}])??[];
    for(const l of logs.slice(0,40)){const k=cfg.find(([,[e]])=>t(e)===l.topics[0])[0];await add(k,chain,l);}}
  const ex=await rpc(chain,'eth_getLogs',[{topics:[t('ExecutionSuccess(bytes32,uint256)')],fromBlock:'0x'+s.toString(16),toBlock:'0x'+(s+100).toString(16)}])??[];
  for(const l of ex.slice(0,12))for(const k of['transfer','approve','native'])await add(k,chain,l);
  if(Object.entries(want).every(([k,[,n]])=>(got[k]??[]).length>=n))break;}
const extra=[];for(const [k,l] of Object.entries(got))l.forEach((c,i)=>extra.push({...c,split:i%2?'holdout':'dev',mode:Math.floor(i/2)%2?'executed':'pending'}));
const old=JSON.parse(fs.readFileSync('eval/data/original.json')).map(c=>({chain:8453,safe:c.safe,hash:c.hash,txHash:c.txHash,block:c.block,to:c.to,value:c.value,data:c.data,operation:c.operation,kind:c.method,split:'regression',mode:c.txHash?'executed':'pending'}));
const all=[...have.filter(c=>!c.common),...extra.map(c=>({...c,common:true})),...old];fs.writeFileSync('eval/data/cases.json',JSON.stringify(all,null,1));
console.log(Object.fromEntries(Object.entries(got).map(([k,v])=>[k,v.length])),['dev','holdout','regression'].map(s=>s+' '+all.filter(c=>c.split===s).length).join(', '));
