// Samples real multisig executions straight from chain logs, stratified by function so common ones do not dominate.
// Dev and holdout never share a Safe. No Safe API quota used.
import fs from 'node:fs'; import { decodeFunctionData, parseAbi, keccak256, toBytes, hashTypedData } from 'viem';
const T=process.env.THIRDWEB_RPC_URL; const RPC={8453:T,1:T.replace(/\/\/[^./]+\./,'//1.')};
const rpc=async(c,m,p)=>{for(let i=0;i<5;i++){try{const j=await fetch(RPC[c],{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:1,jsonrpc:'2.0',method:m,params:p}),signal:AbortSignal.timeout(30000)}).then(r=>r.json());if(j.result!==undefined)return j.result;if(i==4)throw Error(JSON.stringify(j.error).slice(0,120));}catch(e){if(i==4)throw e;}await new Promise(r=>setTimeout(r,800*(i+1)));}};
const OK=keccak256(toBytes('ExecutionSuccess(bytes32,uint256)'));
const abi=parseAbi(['function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)']);
let seed=20261225; const rnd=()=>{seed=(seed*1103515245+12345)%2147483648;return seed/2147483648;};
const pool=[];
for(const [chain,n,span,back] of [[8453,70,400,14_000_000],[1,30,60,250_000]]){
  const head=Number(await rpc(chain,'eth_blockNumber',[]));
  const starts=Array.from({length:n},()=>head-1000-Math.floor(rnd()*back));
  await Promise.all([0,1,2,3].map(async()=>{while(starts.length){const s=starts.pop();let logs;try{logs=await rpc(chain,'eth_getLogs',[{topics:[OK],fromBlock:'0x'+s.toString(16),toBlock:'0x'+(s+span).toString(16)}]);}catch{continue;}
    const seen=new Set();for(const l of logs.sort(()=>rnd()-.5).slice(0,25)){if(seen.has(l.address))continue;seen.add(l.address);const tx=await rpc(chain,'eth_getTransactionByHash',[l.transactionHash]).catch(()=>null);
      if(!tx||tx.to?.toLowerCase()!==l.address.toLowerCase()||!tx.input.startsWith('0x6a761202'))continue;
      const [to,value,data,operation]=decodeFunctionData({abi,data:tx.input}).args; if(data.length>40000)continue;
      pool.push({chain,safe:l.address,hash:l.topics[1]??l.data.slice(0,66),txHash:tx.hash,block:Number(tx.blockNumber),to,value:value.toString(),data,operation,key:(data.length>=10?data.slice(0,10):'native')});}}}));
  console.log(chain,'pool',pool.length);
}
const inner=c=>{if(c.key!=='0x8d80ff0a')return c.key;const h=c.data.slice(138);return 'batch:'+(h.slice(170,178)||'?');};
pool.sort((a,b)=>a.txHash<b.txHash?-1:1); const count=new Map(),safes=new Set(),pick=[];
for(const c of pool){const k=inner(c),n=count.get(k)??0;if(safes.has(c.safe)||n>=(k==='0xa9059cbb'?3:2))continue;safes.add(c.safe);count.set(k,n+1);pick.push({...c,kind:k});}
console.log('distinct kinds',count.size,'picked',pick.length);
const kinds=[...count.keys()].sort(()=>rnd()-.5),ordered=[];for(let r=0;r<3;r++)for(const k of kinds){const x=pick.filter(p=>p.kind===k)[r];if(x)ordered.push(x);}
const use=ordered.slice(0,56);use.forEach((c,i)=>{c.split=i%2?'holdout':'dev';c.mode=Math.floor(i/2)%2?'executed':'pending';delete c.key;});
fs.writeFileSync('eval/data/cases.json',JSON.stringify(use,null,1));
const d=use.filter(c=>c.split==='dev');console.log('dev',d.length,'holdout',use.length-d.length);for(const c of d)console.log(c.chain,c.mode,c.kind,c.txHash.slice(0,12));
