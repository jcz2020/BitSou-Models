import {test} from 'node:test'
import assert from 'node:assert/strict'
import {normalize, parseCatalogJSON} from './catalog.mjs'
const sub={m:{mode:'chat',litellm_provider:'a',input_cost_per_token:0.000001,output_cost_per_token:0.000002}}
const extras={models:[],aliases:{}}
const parse=text=>parseCatalogJSON(Buffer.from(text))
test('原始目录按对象检查解码后的键，拒绝重复、非法 UTF-8 和无效代理项',()=>{
  for(const text of [
    '{"cost":{"input":0.1,"input":5,"output":2}}',
    '{"cost":{"input":0.1,"\\u0069nput"  \n :5}}',
    '{"models":[{"subscription":true,"subscription":false}]}',
    '{"m":{},"m":{}}','{"💬":{},"\\ud83d\\udcac":{}}','{"__proto__":{},"__proto__":{}}'
  ]) assert.throws(()=>parse(text),/重复字段/)
  for(const text of ['{"\\ud800":1}','{"name":"\\udc00"}','{"a":"unfinished']) assert.throws(()=>parse(text))
  assert.throws(()=>parseCatalogJSON(Buffer.from([34,0xff,34])))
  const ok=[{name:'price }{ "input" : -1e-999 反斜杠\\',cost:{input:1}},{name:'💬',cost:{input:2}}]
  assert.deepEqual(parse(JSON.stringify(ok)),ok)
})
test('原文中的金额、指数和整数不可在解析时被静默改写',()=>{
  for(const raw of ['0.10000000000000001','1e-500','-1e-500','1e+500','1e-514','9007199254740993','0.'+'0'.repeat(128)]) {
    for(const field of ['input','cache_read','input_cost_per_token','cache_creation_input_token_cost']) {
      assert.throws(()=>parse('{"'+field+'":'+raw+'}'),/精度|过长|越界/)
    }
  }
  assert.deepEqual(parse('[0.1000,1.2e-7,0.00000123456789012345,0e+1,2.50E+3,12.00e-1]'),
    [0.1,1.2e-7,0.00000123456789012345,0,2500,1.2])
  const meta=parse('{"a":{"models":{"m":{"cost":{"input":0.1000,"output":2,"cache_read":0}}}}}')
  const record=parse('{"mode":"chat","litellm_provider":"a","input_cost_per_token":1.2e-7,"output_cost_per_token":2e-6}')
  const data=normalize(meta,{m:record},extras)
  assert.deepEqual(data.prices.map(q=>[q.cost.input,q.eligible]),[[0.1,true],[0.12,true]])
})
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
function historicalSnapshot(){
  // 旧快照只用于重放，已签发的旧版本不能按新规则改写。
  const version='1798319777057'
  const read=name=>fs.readFileSync(new URL('site/'+version+'/'+name,import.meta.url))
  verifySnapshot(version,read,fs.readFileSync(new URL('catalog.pub',import.meta.url)))
  return Object.fromEntries(['models','capabilities','vendors','prices','aliases'].map(k=>[k,JSON.parse(read(k+'.json'))]))
}
test('用历史签名快照中的实际报价复核每图、每万字符、分辨率及时长单位',()=>{
  const {prices:previous}=historicalSnapshot()
  const meta={}, sub={}
  for(const {source,model,vendor,cost,raw} of previous) {
    if(source==='metadata' && Object.keys(cost).some(k=>k.startsWith('per_'))) {
      const provider=meta[vendor]??={models:{}}
      provider.models[model]={cost}
    }
    if(source==='sub2api' && ['gpt-live-1','grok-imagine-image','grok-imagine-video','grok-voice-2.0'].includes(model)){
      sub[model]={...raw,litellm_provider:vendor}
    }
  }
  const data=normalize(meta,sub,extras,fixed)
  const prices=data.prices.filter(p=>p.source==='metadata')
  for(const [unit,count] of [['per_image',5],['per_10k_chars',12],['per_second',4]]) {
    assert.equal(prices.filter(p=>p.unit===unit).length,count)
  }
  assert.equal(prices.find(p=>p.model==='muse-image-1.0').cost.per_image,0.01)
  assert.deepEqual(data.prices.filter(p=>p.source==='sub2api').map(p=>p.unit),['per_second','per_image','mixed','mixed'])
  assert(data.prices.every(p=>!p.eligible))
  data.prices[0].unit='million_tokens'
  assert.throws(()=>validate(data,fixed),/单位/)
})
test('重放全部历史报价，搜索与 Token 并存的 153 条全部为 mixed，自动准入集合不变',()=>{
  const data=historicalSnapshot()
  const meta={}, sub={}
  for(const {source,model,vendor,cost,raw} of data.prices) {
    if(source==='metadata') (meta[vendor]??={models:{}}).models[model]={cost}
    else {
      assert.equal(source,'sub2api')
      sub[model]={...raw,litellm_provider:vendor}
    }
  }
  const key=q=>JSON.stringify([q.source,q.vendor,q.model])
  const quotes=normalize(meta,sub,extras,fixed).prices
  const queries=quotes.filter(q=>q.raw?.search_context_cost_per_query)
  assert.equal(queries.length,153)
  assert(queries.every(q=>q.unit==='mixed' && q.cost.input>0 && q.cost.output>0 && !q.eligible))
  // 原先仅靠图像或时长等字段识别了 12 条，另外 141 条只有查询费能揭示混合计价。
  assert.equal(queries.filter(q=>!Object.keys(q.raw).some(k=>/^(input|output)_cost_per_(image|second)$/.test(k))).length,141)
  const units=new Map(quotes.map(q=>[key(q),q.unit]))
  assert.equal(units.size,997)
  // 上版未完整保留输入源，仅替换单位，复用已签发的供应商、模式和能力再核验准入。
  const eligible=data.prices.filter(q=>q.eligible).map(key)
  assert.equal(eligible.length,179)
  data.prices=data.prices.map(q=>({...q,unit:units.get(key(q))}))
  validate(data,fixed)
  assert.deepEqual(data.prices.filter(q=>q.eligible).map(key),eligible)
})
test('按查询、字符和视频时长的费率保留原值，零查询费和异常档位不会放宽准入',()=>{
  const mixed={...sub.m,search_context_cost_per_query:{low:0,high:0.01}}
  const data=normalize({},{
    a:mixed,b:{litellm_provider:'a',search_context_cost_per_query:{low:0.025}},
    c:{...sub.m,google_maps_grounding_cost_per_query:0.025},
    d:{...sub.m,input_cost_per_character:1e-7},e:{...sub.m,input_cost_per_video_per_second:0.02},
    f:{...sub.m,search_context_cost_per_query:{low:0,high:0}},g:sub.m
  },extras,fixed)
  assert.deepEqual(data.prices.map(q=>q.unit),['mixed','per_query','mixed','mixed','mixed','million_tokens','million_tokens'])
  assert.deepEqual(data.prices.filter(q=>q.eligible).map(q=>q.model),['g'])
  assert.deepEqual(data.prices[0].raw.search_context_cost_per_query,mixed.search_context_cost_per_query)
  for(const value of [null,[],{},0.1,{low:-1},{low:'0.01'},{low:0.1,high:Infinity}]) {
    assert.throws(()=>normalize({},{m:{...sub.m,search_context_cost_per_query:value}},extras,fixed),/invalid/)
  }
  data.prices[0].unit='million_tokens'
  assert.throws(()=>validate(data,fixed),/单位/)
  data.prices[0].unit='mixed'
  Object.assign(data.prices[5],{complex:false,eligible:true})
  assert.throws(()=>validate(data,fixed))
})
test('混合或未知计价维度不可导入，图像 Token 不按图片计量',()=>{
  const data=normalize({a:{models:{
    m:{cost:{input:1,output:2,per_image:0.1}}, n:{cost:{per_frame:0.1}}, z:{}
  }}},{...sub,t:{...sub.m,input_cost_per_image_token:0.00001}},extras,fixed)
  assert.deepEqual(data.prices.map(p=>[p.unit,p.eligible]),[
    ['mixed',false],['unknown',false],['unknown',false],['million_tokens',true],['million_tokens',false]
  ])
  assert.throws(()=>normalize({a:{models:{v:{cost:{per_second_720p:-1}}}}},{},extras))
})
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
test('供应商计费说明按字段和值复核，不能通过改写 complex 和 eligible 放行',()=>{
  const toggle={param:'enable_thinking',value:true}
  for(const billing of [{},{owner:'alibaba',priority:20,thinkingToggle:toggle},{priority:0,thinkingToggle:{...toggle,value:false}}]){
    const data=normalize({a:{...provider,billing}},sub,extras,fixed)
    assert(data.prices.every(q=>q.eligible))
    const copy=structuredClone(data)
    copy.models.m[0].billing=billing
    assert.throws(()=>validate(copy,fixed))
    data.vendors['sub2api/a'].billing=billing
    assert.throws(()=>validate(data,fixed))
  }
  for(const billing of [null,[],{cacheWrite12h:2.5},{owner:''},{owner:null},{owner:{fee:2}},{priority:'5'},
    {priority:{multiplier:4}},{priority:1.5},{priority:2**53},...[null,{},[],{param:'x'},{param:' ',value:true},
      {param:'x',value:0},{param:'x',value:{fee:1}},{...toggle,extra:1}].map(thinkingToggle=>({thinkingToggle}))]){
    const data=normalize({a:{...provider,billing}},{},extras,fixed)
    assert(!data.prices[0].eligible && data.prices[0].complex)
    Object.assign(data.prices[0],{eligible:true,complex:false})
    assert.throws(()=>validate(data,fixed))
  }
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

import {createHash, generateKeyPairSync, sign, verify} from 'node:crypto'
import {signedHead, verifyPublication} from './catalog.mjs'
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

test('模型和供应商 ID、状态及订阅在生成和复读时保持一致',()=>{
  for(const [vendor,model] of [
    [{id:'b'},{}],[{}, {id:'other'}],[{}, {id:null}],[{id:false},{}],
    ...[null,false,0,'','disabled',[],{}].map(status=>[{}, {status}])
  ]){
    const data=normalize({a:{...vendor,models:{m:{...priced,...model}}}},{},extras,fixed)
    assert(!data.prices[0].eligible)
    Object.assign(data.prices[0],{eligible:true,complex:false})
    assert.throws(()=>validate(data,fixed))
  }
  for(const status of ['active','beta']){
    const data=normalize({a:{id:'a',models:{m:{...priced,id:'m',status}}}},{},extras,fixed)
    assert(data.prices[0].eligible)
    for(const values of [{currency:'EUR'},{subscription:true},{id:'other'}]){
      const copy=structuredClone(data)
      Object.assign(copy.vendors['metadata/a'],values)
      assert.throws(()=>validate(copy,fixed))
    }
  }
  for(const deprecation_date of [null,false,0,'','2027-01-01']){
    assert(!normalize({},{m:{...sub.m,deprecation_date}},extras,fixed).prices[0].eligible)
  }
})

test('历史音频 Token、额外模态和缓存保留原始单位，不能自动套用文字价格',()=>{
  const original=historicalSnapshot().prices.find(q=>q.model==='gemini-4-live-translate')
  const record={litellm_provider:original.vendor,...original.raw}
  for (const entry of [record,...['input_cost_per_image_token','output_cost_per_reasoning_token','input_cost_per_video_token',
    'cache_read_input_audio_token_cost','cache_creation_input_image_token_cost_batches'].map(k=>({litellm_provider:'a',[k]:1e-6}))]){
    const {prices}=normalize({},{a:entry,b:{...entry,input_cost_per_second:.01}},extras,fixed)
    assert.deepEqual(prices.map(q=>q.unit),['million_tokens','mixed'])
    assert(prices.every(q=>!q.eligible))
    assert.deepEqual(prices[0].raw,Object.fromEntries(Object.entries(entry).filter(([k])=>k!=='litellm_provider')))
  }
  assert.throws(()=>normalize({},{bad:{...sub.m,input_cost_per_audio_token:'bad'}},extras,fixed))
})

test('每百万 Token 价格必须能按十进制还原原始单价',()=>{
  const input_cost_per_token=0.00000123456789012345
  const data=normalize({},{m:{...sub.m,input_cost_per_token}},extras,fixed)
  assert.equal(data.prices[0].cost.input,1.23456789012345)
  assert(data.prices[0].eligible)
  data.prices[0].cost.input=1.2345678901234
  assert.throws(()=>validate(data,fixed))
  // 在两次浮点转换中，1.2345678901234003 也能还原回这个原始值。
  const v=parse('0.0000012345678901234002')
  assert.throws(()=>normalize({},{m:{...sub.m,input_cost_per_token:v}},extras,fixed),/换算损失精度/)
  data.prices[0].raw.input_cost_per_token=v
  data.prices[0].cost.input=1.2345678901234003
  assert.throws(()=>validate(data,fixed),/换算损失精度/)
})

test('发布前复读签名、时间、清单和全部候选，拒绝签名有效但金额或身份不一致的版本',()=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519')
  const version='1798319777057',checked=Number(version)+1
  const encode=v=>Buffer.from(JSON.stringify(v)+'\n')
  const old=JSON.parse(fs.readFileSync(new URL('site/'+version+'/manifest.json',import.meta.url)))
  function fixture(change=()=>{},transform=(_,bytes)=>bytes){
    const data=normalize({a:provider},sub,extras,fixed)
    const manifest={...old,counts:[1,1,2,1],files:{}}
    change(data,manifest)
    const files={'latest.json':signedHead(version,checked,privateKey,publicKey)}
    for(const [key,value] of Object.entries(data)){
      const bytes=transform(key,encode(value)), name=key+'.json'
      files[version+'/'+name]=bytes
      manifest.files[name]={size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
    }
    const bytes=encode(manifest)
    files[version+'/manifest.json']=bytes
    files[version+'/manifest.sig']=Buffer.from(sign(null,bytes,privateKey).toString('base64'))
    return files
  }
  const verifyFiles=(files,at=checked)=>verifyPublication(name=>files[name],publicKey,at)
  assert.deepEqual(verifyFiles(fixture()),{version,checked,counts:[1,1,2,1],eligible:2})
  for(const bad of [
    (data,m)=>m.counts[0]++,
    data=>data.prices[1].cost.input++,
    data=>data.prices[1].raw.input_cost_per_second=1,
    data=>data.models.m[0].id='other',
    data=>data.models.m[0].status=false,
    data=>data.capabilities.m[0].vendor='metadata/invalid'
  ]) assert.throws(()=>verifyFiles(fixture(bad)))
  for(const replacement of ['"input":0.1,"input":1','"input":1.00000000000000001']){
    const malformed=fixture(undefined,(key,bytes)=>key==='prices'
      ?Buffer.from(bytes.toString().replace('"input":1',replacement)):bytes)
    assert.throws(()=>verifyFiles(malformed),/重复字段|精度/)
  }
  const invalid=fixture()
  invalid['latest.json']=encode({...JSON.parse(invalid['latest.json']),checked:checked+1})
  assert.throws(()=>verifyFiles(invalid),/签名/)
  for(const delta of [-6*60000,25*3600000])assert.throws(()=>verifyFiles(fixture(),checked+delta),/时间/)
})
