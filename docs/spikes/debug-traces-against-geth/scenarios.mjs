import {readFileSync} from 'node:fs'; import {encodeDeployData,encodeFunctionData,getContractAddress} from 'viem'; import {privateKeyToAccount} from 'viem/accounts'; import {CHAIN} from './nodes.mjs';
const S=JSON.parse(readFileSync(new URL('scen.json',import.meta.url)));
export const accounts=[1,2,3,4].map(i=>privateKeyToAccount('0x'+String(i).repeat(64)));
const nonces=accounts.map(()=>0);
const [A,B,C,D]=[0,1,2,3];
const call=(i,to,data,o={})=>({i,to,data,...o}); const fn=(k,f,args=[])=>encodeFunctionData({abi:S[k].abi,functionName:f,args});
const G=5_000_000n;
async function sign(t){const {i,name,type='eip1559',auth,...tx}=t;const nonce=nonces[i]++;const fees=type==='legacy'||type==='eip2930'?{gasPrice:10n**10n}:{maxFeePerGas:10n**10n,maxPriorityFeePerGas:1n};
 const authorizationList=auth&&await Promise.all(auth.map(async a=>accounts[a.i].signAuthorization({contractAddress:a.to,chainId:a.chainId??CHAIN,nonce:a.nonce??(a.i===i?nonces[i]:nonces[a.i]++)})));
 if(auth)for(const a of auth)if(a.i===i)nonces[i]++;
 const raw=await accounts[i].signTransaction({chainId:CHAIN,type,nonce,gas:G,value:0n,...fees,...tx,...(authorizationList?{authorizationList}:{})});return {name,raw,to:tx.to,data:tx.data}}
export async function scenarios(){
 const child=getContractAddress({from:accounts[A].address,nonce:0n}), main=getContractAddress({from:accounts[A].address,nonce:1n});
 const m=(name,f,o={},args)=>({name,...call(A,main,fn('Main',f,args),o)});
 const raw=(name,code,o={})=>({name,i:A,to:undefined,data:code,...o}); // run as init code
 const acl=[{address:main,storageKeys:['0x'+'0'.repeat(64),'0x'+'0'.repeat(63)+'2']},{address:child,storageKeys:['0x'+'0'.repeat(64)]}];
 const blocks=[
  [raw('deploy child',encodeDeployData({abi:S.Child.abi,bytecode:S.Child.bytecode,args:[1n]})),raw('deploy main',encodeDeployData({abi:S.Main.abi,bytecode:S.Main.bytecode,args:[child]}),{value:10n**18n})],
  [m('calls','calls',{value:7n})],[m('try/catch, 9 failures','tryAll')],[m('delegatecall and callcode','delegates')],[m('staticcall','statics')],[m('creates','creates',{value:1000n})],
  [m('precompiles','precompiles')],[m('edges','edges')],[m('refunds','clear')],[m('revert, 2 deep','boom')],[m('custom error','boomCustom')],[m('out of gas, nested','oog',{gas:200000n})],[m('env','env')],
  [m('block: 1 of 4','calls',{value:1n}),m('block: 2 of 4, fails','boom'),{name:'block: 3 of 4, transfer',...call(A,accounts[B].address,undefined,{value:5n,gas:21000n})},m('block: 4 of 4','calls',{value:1n})],
  [{name:'transfer to nobody',...call(B,'0x'+'77'.repeat(20),undefined,{value:1n,gas:21000n})}],[{name:'data to an account',...call(B,'0x'+'77'.repeat(20),'0x1234',{gas:30000n})}],
  [{name:'to a precompile',...call(B,'0x0000000000000000000000000000000000000002','0x616263',{gas:50000n})}],
  [raw('deployment that reverts',encodeDeployData({abi:S.Child.abi,bytecode:S.Child.bytecode,args:[13n]}))],[raw('stack underflow','0x600101')],[raw('undefined opcode','0x60010c')],[raw('invalid jump','0x600456')],[raw('INVALID','0xfe')],
  [raw('returndatacopy out of bounds','0x6001600060003e')],[raw('stack overflow','0x5b6001600056',{gas:300000n})],[raw('huge memory','0x6001637fffffff52')],[raw('memory as it grows','0x60ff60205260aa60415360206040f3')],
  [raw('push cut by the end of the code','0x61ff')],[raw('code that starts with 0xef','0x60ef60005360016000f3')],[raw('clz and push0','0x5f1e600052')],
  [{name:'floor of the calldata price',...call(B,'0x'+'77'.repeat(20),'0x'+'ff'.repeat(3000),{gas:200000n})}],
  [m('legacy','calls',{type:'legacy'})],[m('access list','calls',{type:'eip2930',accessList:acl})],[m('1559 with an access list','calls',{accessList:acl})],[m('access list, out of gas','oog',{accessList:acl,gas:120000n})],
  [{name:'7702, own code',i:C,to:accounts[C].address,data:fn('Main','edges'),type:'eip7702',auth:[{i:C,to:main}],value:3n}],
  [{name:'7702, delegates others, one bad',i:B,to:accounts[D].address,data:fn('Child','set',[5n]),type:'eip7702',auth:[{i:D,to:child},{i:D,to:main,chainId:5,nonce:0}]}],
  [{name:'7702 account called later',i:B,to:accounts[D].address,data:fn('Child','set',[6n])}],
  [{name:'7702 that reverts',i:B,to:accounts[D].address,data:fn('Child','failRequire'),type:'eip7702',auth:[{i:D,to:child}]}],
  [m('selfdestruct','dies',{value:9n})],
  [m('call after selfdestruct','calls')],
  [raw('empty deployment','0x')],
 ];
 const out=[];for(const b of blocks){const l=[];for(const t of b)l.push(await sign(t));out.push(l)}return {blocks:out,child,main,S};
}
