// Writes packages/webevm/test/fixtures/chains-hurt-by-0.18.json: chains that an engine failure hurt, as
// webevm 0.18.0 saves them in its log. In a folder where webevm@0.18.0 and viem are installed, next to a copy
// of this file:
//   node saved-by-0.18.mjs /path/to/chains-hurt-by-0.18.json
import {createNode} from 'webevm';import {privateKeyToAccount} from 'viem/accounts';import {writeFileSync} from 'node:fs';
const a=privateKeyToAccount('0x'+'11'.repeat(32)),A='0x'+'44'.repeat(20),B='0x'+'55'.repeat(20);const out=[];
for(const [by,stateHistory,computeStateRoot] of [['transaction',true,false],['transaction',false,false],['transaction',true,true],['read',true,false],['read',false,true],['read',false,false]]){
 const s={compactEvery:1e9,compactWhenIdle:false,base:null,records:[],async loadLog(){return null},async appendLog(r){this.records.push(...structuredClone(r))},async compactLog(b,c){this.base=structuredClone(b);this.covers=c;this.records=this.records.filter(r=>r.seq>c)}};
 const n=await createNode({chainId:31337,computeStateRoot,genesisTimestamp:1n,blockEnv:{timestamp:9n},initialBalances:{[a.address]:10n**21n},...(stateHistory?{stateHistory:{blocks:16}}:{}),persistence:s});const q=(m,...p)=>n.request({method:m,params:p});
 const send=async(to,nonce)=>q('eth_sendRawTransaction',await a.signTransaction({chainId:31337,type:'eip1559',nonce,to,gas:300000n,value:to===B?1n:0n,maxFeePerGas:3n*10n**9n,maxPriorityFeePerGas:0n})).catch(()=>{});
 await q('evm_setCode',A,'0x60075f555f5f60c05f5f600a5af100');await send(B,0);await send(B,1);
 if(by==='read')await q('eth_call',{from:a.address,to:A},'latest').catch(()=>{});else await send(A,2);
 for(let i=0;i<2;i++)await send(B,Number(await q('eth_getTransactionCount',a.address,'latest')));await n.dispose();
 out.push({by,stateHistory,computeStateRoot,store:JSON.parse(JSON.stringify({base:s.base,covers:s.covers,records:s.records},(k,v)=>v instanceof Uint8Array?'0x'+Buffer.from(v).toString('hex'):v))})}
writeFileSync(process.argv[2],JSON.stringify(out,null,'\t')+'\n');process.exit();
