// 只读取固定提交的 JSON，绝不执行上游脚本或计费表达式。
import {createHash, sign, verify} from 'node:crypto'
import fs from 'node:fs'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

const sha = data => createHash('sha256').update(data).digest('hex')
const encode = value => Buffer.from(JSON.stringify(value) + '\n')
const ordered = obj => Object.fromEntries(Object.entries(obj).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0))
const pick = (obj, keys) => Object.fromEntries(keys.filter(k=>Object.hasOwn(obj,k)).map(k=>[k,obj[k]]))
const plain = v => v && typeof v === 'object' && !Array.isArray(v)
const checkID = id => assert(typeof id === 'string' && id.trim() === id && id.length && id.length <= 256 && !/[\x00-\x1f\x7f]/.test(id))
const rates = {input_cost_per_token:'input',output_cost_per_token:'output',cache_read_input_token_cost:'cache_read',cache_creation_input_token_cost:'cache_write'}
const costs = new Set(['input','output','cache_read','cache_write'])
const tokenRate = n => typeof n === 'number' ? Number((n * 1e6).toPrecision(14)) : null
const payloadNames = ['models','vendors','capabilities','prices','aliases']
const sources = [['basellm/llm-metadata','dist/api/all.json'],['Wei-Shaw/model-price-repo','model_prices_and_context_window.json']]

// 未审查过的字段可能是新计费规则。用白名单判定，不能靠 cost/price 等关键字猜测。
const vendorFields = ['api','billing','currency','doc','env','iconURL','id','lobeIcon','models','name','npm','subscription']
const modelFields = ['attachment','canonical_model_id','cost','currency','description','family','id','interleaved','knowledge',
  'last_updated','limit','modalities','name','open_weights','provider','reasoning','reasoning_options','release_date',
  'status','structured_output','subscription','temperature','tool_call','type']
const subFields = ['litellm_provider','mode','max_input_tokens','max_output_tokens','max_tokens','currency','source',
  'deprecation_date','deprecation_source','successor_model','reasoning_effort_levels','subscription',
  'supported_endpoints','supported_modalities','supported_input_modalities','supported_output_modalities',
  'supports_function_calling','supports_tool_choice','supports_vision','supports_prompt_caching','supports_reasoning',
  'supports_native_streaming','supports_response_schema','supports_system_messages','supports_video_input',
  'supports_max_reasoning_effort','supports_none_reasoning_effort','supports_xhigh_reasoning_effort']
const unknown = (obj,fields) => Object.keys(obj).filter(k=>!fields.includes(k))
function optionalFields(value, fields) {
  return value !== undefined && (!plain(value) || unknown(value, fields).length > 0)
}
function hasSubscription(...records) {
  for(const record of records) if(Object.hasOwn(record,'subscription')) assert.equal(typeof record.subscription,'boolean')
  return records.some(record=>record.subscription===true)
}
function effective(date, today) {
  if(date === undefined) return true
  if(typeof date !== 'string' || !/^\d{4}-\d{2}(-\d{2})?$/.test(date)) return false
  // 只有月份时，等该月结束再视为已发布。
  const parsed = Date.parse(date)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(date) &&
    (date.length === 7 ? date < today.slice(0,7) : date <= today)
}
function checkRate(cost) {
  assert(plain(cost))
  for(const k of costs) if(Object.hasOwn(cost,k)) assert(Number.isFinite(cost[k]) && cost[k] >= 0, 'invalid rate')
}
function eligibleQuote(q, info, today) {
  return q.cost.input > 0 && q.cost.output > 0 && q.currency === 'USD' && !q.subscription && !q.complex &&
    Object.keys(q.cost).every(k=>costs.has(k) || k==='currency' && q.cost.currency==='USD') &&
    (!info.status || ['active','beta'].includes(info.status)) && !info.deprecation_date && effective(info.release_date,today)
}
export function normalize(meta, sub, extras, today = new Date().toISOString().slice(0,10)) {
  assert(plain(meta) && plain(sub) && plain(extras) && Array.isArray(extras.models) && plain(extras.aliases))
  const models = Object.create(null), vendors = Object.create(null), capabilities = Object.create(null), prices = []
  function add(id, vendor, item, capability, quote) {
    checkID(id); checkID(vendor)
    const key = quote.source + '/' + vendor
    ;(models[id] ??= []).push({...item,vendor:key})
    ;(capabilities[id] ??= []).push({...capability,vendor:key})
    checkRate(quote.cost)
    const eligible = eligibleQuote(quote,item,today)
    // currency 属于报价层。保留非标维度，但不让价格解析器把货币代码当作数值费率。
    const cost = Object.fromEntries(Object.entries(quote.cost).filter(([k])=>k!=='currency'))
    prices.push({model:id,vendor,unit:'million_tokens',...quote,cost,eligible})
  }
  for (const [vendor,p] of Object.entries(ordered(meta))) {
    checkID(vendor)
    assert(plain(p) && plain(p.models))
    vendors['metadata/'+vendor] = pick(p,['name','api','doc','subscription','currency','billing'])
    const vendorComplex = unknown(p,vendorFields).length>0 ||
      optionalFields(p.billing,['owner','priority','thinkingToggle']) ||
      optionalFields(p.billing?.thinkingToggle,['param','value'])
    for (const [id,m] of Object.entries(ordered(p.models))) {
      assert(plain(m))
      const cost=m.cost ?? {}
      assert(plain(cost))
      const currencies=[cost.currency,m.currency,p.currency].filter(c=>c!==undefined)
      const fields=unknown(m,modelFields)
      add(id,vendor,pick(m,['name','limit','status','release_date','family','type']),pick(m,['modalities','tool_call','reasoning','structured_output','attachment']),{
        source:'metadata',endpoint:m.provider?.api ?? p.api ?? '',subscription:hasSubscription(p,m),
        currency:currencies.length ? currencies[0] : 'USD',cost,
        complex:vendorComplex || new Set(currencies).size>1 || fields.length>0 ||
          optionalFields(m.provider,['api','npm','shape']) || (m.type!==undefined && m.type!=='chat') ||
          unknown(cost,[...costs,'currency']).length>0,
        modes:m.experimental?.modes
      })
    }
  }
  for (const [id,m] of Object.entries(ordered(sub))) {
    assert(plain(m))
    const vendor=m.litellm_provider
    checkID(vendor)
    vendors['sub2api/'+vendor]={name:vendor}
    const dimensions = unknown(m,subFields)
    const raw = pick(m,dimensions)
    const cost = Object.fromEntries(Object.entries(rates).filter(([k])=>Object.hasOwn(m,k)).map(([k,v])=>[v,tokenRate(m[k])]))
    add(id,vendor,pick(m,['mode','max_input_tokens','max_output_tokens','successor_model','deprecation_date']),
      pick(m,Object.keys(m).filter(k=>/^support/.test(k))),{
        source:'sub2api',endpoint:m.source ?? '',subscription:hasSubscription(m),currency:m.currency===undefined?'USD':m.currency,cost,raw,
        complex:m.mode!=='chat' || dimensions.some(k=>!Object.hasOwn(rates,k))
      })
  }
  for (const entry of extras.models) {
    const {id,vendor,info={},capability={},cost}=entry
    assert(plain(cost) && plain(info) && plain(capability) && typeof entry.evidence==='string' && /^https:\/\//.test(entry.evidence))
    vendors['curated/'+vendor]={name:vendor}
    const complex = unknown(entry,['id','vendor','info','capability','cost','evidence','currency','subscription']).length>0 ||
      unknown(info,['name','family','status','release_date','deprecation_date','limit']).length>0
    add(id,vendor,info,capability,{source:'curated',endpoint:entry.evidence,currency:entry.currency,subscription:hasSubscription(entry),cost,complex})
  }
  for(const [a,b] of Object.entries(extras.aliases)) {
    checkID(a); checkID(b); assert(!models[a] && models[b] && !Object.hasOwn(extras.aliases,b))
  }
  const data = {models:ordered(models),vendors:ordered(vendors),capabilities:ordered(capabilities),prices,aliases:ordered(extras.aliases)}
  validate(data,today)
  return data
}

// 以输出文件之间的引用关系复核序列化后的内容。拒绝覆盖同供应商同模型的两份报价。
export function validate(data, today = new Date().toISOString().slice(0,10)) {
  const {models,vendors,capabilities,prices,aliases}=data
  assert.deepEqual(Object.keys(models),Object.keys(capabilities))
  const offers=new Map()
  for(const [id,items] of Object.entries(models)) {
    checkID(id)
    assert(items.length && items.length===capabilities[id].length)
    for(const [i,info] of items.entries()) {
      const key=JSON.stringify([id,info.vendor])
      assert(Object.hasOwn(vendors,info.vendor) && !offers.has(key) && capabilities[id][i].vendor===info.vendor)
      offers.set(key,info)
    }
  }
  for(const q of prices) {
    const key=JSON.stringify([q.model,q.source+'/'+q.vendor])
    const info=offers.get(key)
    assert(info && offers.delete(key))
    assert(typeof q.endpoint==='string' && q.endpoint.length<=4096 && typeof q.currency==='string' && /^[A-Z]{3}$/.test(q.currency))
    assert(q.unit==='million_tokens' && typeof q.complex==='boolean' && typeof q.subscription==='boolean')
    checkRate(q.cost)
    assert.equal(q.eligible,eligibleQuote(q,info,today))
  }
  assert.equal(offers.size,0)
  for(const [a,b] of Object.entries(aliases)) assert(!Object.hasOwn(models,a) && Object.hasOwn(models,b) && !Object.hasOwn(aliases,b))
}
async function get(url,auth=false) {
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000),
    headers:auth && process.env.GH_TOKEN ? {Authorization:'Bearer '+process.env.GH_TOKEN}:{}})
  if(!res.ok) throw Error(url+' '+res.status)
  const chunks=[]
  let length=0
  for await(const part of res.body) {
    length+=part.length
    assert(length<=32*1024*1024,'source too large')
    chunks.push(part)
  }
  assert(length>0)
  return Buffer.concat(chunks)
}
async function source(repo,path) {
  const rev=JSON.parse(await get('https://api.github.com/repos/'+repo+'/commits/HEAD',true)).sha
  assert(/^[a-f0-9]{40}$/.test(rev))
  const url='https://raw.githubusercontent.com/'+repo+'/'+rev+'/'+path
  const bytes=await get(url)
  if(repo.startsWith('Wei-Shaw/')) assert.equal(sha(bytes),(await get(url.replace(/json$/,'sha256'))).toString().trim().split(/\s/)[0])
  return [{repo,rev,path,sha256:sha(bytes)},JSON.parse(bytes)]
}

export function verifySnapshot(version,read,publicKey) {
  assert(/^\d{13}$/.test(version))
  const bytes=read('manifest.json')
  const sig=Buffer.from(read('manifest.sig').toString().trim(),'base64')
  assert(bytes.length<=16384 && verify(null,bytes,publicKey,sig),'invalid signature')
  const manifest=JSON.parse(bytes)
  assert(manifest.schema===1 && version===manifest.version && manifest.sources.length===sources.length)
  for(const [i,[repo,path]] of sources.entries()) {
    const s=manifest.sources[i]
    assert(s.repo===repo && s.path===path && /^[a-f0-9]{40}$/.test(s.rev) && /^[a-f0-9]{64}$/.test(s.sha256))
  }
  assert(manifest.counts.length===4 && manifest.counts.every(n=>Number.isSafeInteger(n)&&n>0))
  assert.equal(Object.keys(manifest.files).length,payloadNames.length)
  for(const name of payloadNames) {
    const file=name+'.json', data=read(file), meta=manifest.files[file]
    assert(data.length<=8*1024*1024 && data.length===meta.size && sha(data)===meta.sha256,'invalid '+file)
    JSON.parse(data)
  }
  return manifest
}

// 即使数据没有变化，读端也需要区分上游巡检正常与持续离线。版本目录本身永不重写。
export function signedHead(version,checked,privateKey,publicKey) {
  assert(/^\d{13}$/.test(version) && Number.isSafeInteger(checked) && checked>=Number(version))
  const body=Buffer.from('BitSou-Models/v1\n'+version+'\n'+checked+'\n')
  const signature=sign(null,body,privateKey)
  assert(verify(null,body,publicKey,signature))
  return encode({version,checked,signature:signature.toString('base64')})
}

async function main() {
  const [[a,meta],[b,sub]]=await Promise.all(sources.map(args=>source(...args)))
  const today=new Date().toISOString().slice(0,10)
  const data=normalize(meta,sub,JSON.parse(fs.readFileSync('curated.json')),today)
  const files={}, payload={}
  for(const k of payloadNames) {
    const name=k+'.json', bytes=encode(data[k])
    assert(bytes.length<=8*1024*1024,'oversized '+name)
    files[name]={sha256:sha(bytes),size:bytes.length}
    payload[name]=bytes
  }
  validate(Object.fromEntries(payloadNames.map(k=>[k,JSON.parse(payload[k+'.json'])])),today)
  const publicKey=fs.readFileSync('catalog.pub')
  const old=fs.existsSync('site/latest.json') ? JSON.parse(fs.readFileSync('site/latest.json')) : null
  const counts=[Object.keys(meta).length,Object.keys(sub).length,data.prices.length,Object.keys(data.models).length]
  assert(counts[0]>=25 && counts[1]>=200 && counts[2]>=500)
  if(old) {
    const last=verifySnapshot(old.version,name=>fs.readFileSync('site/'+old.version+'/'+name),publicKey)
    assert(counts.every((n,i)=>n>=last.counts[i]*0.9),'来源大幅缩减，需要人工复核')
    if(JSON.stringify(last.files)===JSON.stringify(files)) {
      if(!process.argv.includes('--check')) fs.writeFileSync('site/latest.json',signedHead(old.version,Date.now(),process.env.CATALOG_KEY,publicKey))
      return console.log('无数据变化')
    }
  }
  const version=String(Date.now())
  assert(!old || version>old.version)
  const manifest=encode({schema:1,version,sources:[a,b],counts,files})
  console.log({counts,eligible:data.prices.filter(p=>p.eligible).length,version})
  if(process.argv.includes('--check')) return
  const sig=sign(null,manifest,process.env.CATALOG_KEY)
  assert(verify(null,manifest,publicKey,sig))
  const dir='site/'+version
  fs.mkdirSync('site',{recursive:true})
  fs.mkdirSync(dir)
  for (const [name,bytes] of Object.entries(payload)) fs.writeFileSync(dir+'/'+name,bytes)
  fs.writeFileSync(dir+'/manifest.json',manifest)
  fs.writeFileSync(dir+'/manifest.sig',sig.toString('base64')+'\n')
  verifySnapshot(version,name=>fs.readFileSync(dir+'/'+name),publicKey)
  fs.writeFileSync('site/latest.json',signedHead(version,Date.now(),process.env.CATALOG_KEY,publicKey))
}
if(process.argv[1]===fileURLToPath(import.meta.url)) await main()
