import solc from 'solc'; import {readFileSync,writeFileSync} from 'node:fs';
const out=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',sources:{'Scen.sol':{content:readFileSync('Scen.sol','utf8')}},settings:{evmVersion:'cancun',outputSelection:{'*':{'*':['abi','evm.bytecode.object']}}}})));
for(const e of out.errors??[]) if(e.severity==='error') console.log(e.formattedMessage);
writeFileSync('scen.json',JSON.stringify(Object.fromEntries(Object.entries(out.contracts['Scen.sol']).map(([k,v])=>[k,{abi:v.abi,bytecode:'0x'+v.evm.bytecode.object}]))));
