import {test} from 'node:test'
import assert from 'node:assert/strict'
import {normalize} from './catalog.mjs'
const sub={m:{mode:'chat',litellm_provider:'a',input_cost_per_token:0.000001,output_cost_per_token:0.000002}}
const extras={models:[],aliases:{}}
test('套餐、缺字段、零价、复杂价格不能成为普通自动报价',()=>{
  const provider = (cost,subscription=false)=>({subscription,models:{m:{cost}}})
  const card={input:1,output:2}
  const {prices}=normalize({a:provider(card),b:provider(card,true),c:provider({input:1}),d:provider({input:0,output:0}),e:provider({...card,tiers:[]})},sub,extras)
  assert.deepEqual(prices.map(p=>p.eligible),[true,false,false,false,false,true])
  assert.deepEqual(prices.at(-1).cost,card)
  assert.throws(()=>normalize({a:provider({input:-1})},sub,extras))
  assert.throws(()=>normalize({},sub,{models:[],aliases:{m:'m'}}))
})

import fs from 'node:fs'
import {validate, verifySnapshot} from './catalog.mjs'
const priced={cost:{input:1,output:2}}
const provider = {models:{m:priced}}
const fixed='2026-12-26'
test('继承供应商币种和订阅标记，识别按时长计费、未知字段及单边零价',()=>{
  const meta={
    a:{...provider,currency:'CNY'},b:{...provider,billing:{cacheWrite12h:2.5}},
    c:{models:{m:{...priced,subscription:true}}},d:{...provider,tier:1},
    e:{models:{m:{...priced,tariff:{}}}},f:{models:{m:{cost:{input:1,output:0}}}},
    g:{currency:'CNY',models:{m:{cost:{input:1,output:2,currency:'USD'}}}}
  }
  const {prices}=normalize(meta,{},extras)
  assert.equal(prices[0].currency,'CNY')
  assert(prices.every(p=>!p.eligible))
  assert.throws(()=>normalize({a:{...provider,subscription:'false'}},{},extras))
  assert.throws(()=>normalize({a:{...provider,currency:''}},{},extras))
})
test('未来价格、日期不明和未知规则一律不自动生效',()=>{
  const meta={a:{models:{a:{...priced,release_date:'2026-12-27'},b:{...priced,release_date:'2026-12-26'},
    c:{...priced,release_date:'2026-02-30'},d:{...priced,release_date:'2026-12'},e:{...priced,effective_at:'2027-01-01'}}}}
  const offers={a:{...sub.m,valid_from:'2027-01-01'},b:{...sub.m,tariff:{after:1}},c:{...sub.m,off_peak_pricing:{}},
    d:{...sub.m,scheduled_pricing:[]},e:{...sub.m,metadata:{expiry:'2027-05-05'}},f:{...sub.m,subscription:true}}
  const {prices}=normalize(meta,offers,extras,fixed)
  assert.deepEqual(prices.filter(p=>p.eligible).map(p=>p.model),['b'])
  assert.equal(prices[5].raw.valid_from,'2027-01-01')
  assert.throws(()=>normalize({},{a:{...sub.m,output_cost_per_token:Infinity}},extras))
})
test('人工补充和输出引用按照相同标准校验',()=>{
  const entry={id:'m',vendor:'test',cost:priced.cost,currency:'USD',evidence:'https://example.org'}
  const data=normalize({},{},{models:[{...entry,valid_from:'2029-01-01'}],aliases:{m2:'m'}})
  assert(!data.prices[0].eligible)
  data.prices[0].eligible=true
  assert.throws(()=>validate(data))
  assert.throws(()=>normalize({},{},{models:[entry,entry],aliases:{}}))
  assert.throws(()=>normalize({},{},{models:[entry],aliases:{m:'missing'}}))
  assert.throws(()=>normalize({},{},{models:[{...entry,evidence:'javascript:foo'}],aliases:{}}))
})
test('只读核对上版实际签名，拒绝伪造版本、清单和载荷',()=>{
  const readFile = path => fs.readFileSync(new URL(path,import.meta.url))
  const {version}=JSON.parse(readFile('site/latest.json'))
  const read=name=>readFile('site/'+version+'/'+name)
  const pub=readFile('catalog.pub')
  assert.equal(verifySnapshot(version,read,pub).version,version)
  assert.throws(()=>verifySnapshot('0000000000000',read,pub))
  for(const name of ['manifest.json','manifest.sig','prices.json']) {
    assert.throws(()=>verifySnapshot(version,n=>n===name?Buffer.from('bad'):read(n),pub))
  }
})

import {generateKeyPairSync, verify} from 'node:crypto'
import {signedHead} from './catalog.mjs'
test('巡检签名绑定版本和时间，拒绝错配的密钥与倒退的时间',()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519')
  const version='1798319777057', checked=Number(version)+1234
  const head=JSON.parse(signedHead(version,checked,privateKey,publicKey))
  const valid=value=>verify(null,Buffer.from('BitSou-Models/v1\n'+version+'\n'+value+'\n'),publicKey,Buffer.from(head.signature,'base64'))
  assert(valid(checked))
  assert(!valid(checked+1))
  assert.throws(()=>signedHead(version,checked,privateKey,generateKeyPairSync('ed25519').publicKey))
  assert.throws(()=>signedHead(version,Number(version)-1,privateKey,publicKey))
})
