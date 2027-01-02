// 只读取固定提交的 JSON，绝不执行上游脚本或计费表达式。
import {createHash, sign, verify} from 'node:crypto'
import fs from 'node:fs'
import {buildProfiles, profileStats, publishProfiles, verifyProfiles} from './profiles.mjs'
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
// 同读端 catalogAmount 一样比较十进制值。移位后再用浮点数移回来可能
// 恰好舍入成原值，实际上每百万 Token 的金额已经改变了末位。
function decimal(raw, places=0) {
  assert(raw.length<=128,'数字过长')
  const [base,e='0']=raw.toLowerCase().split('e')
  const [whole,frac='']=base.split('.')
  const power=Number(e)-frac.length
  assert(Math.abs(power)<=512,'数字指数越界')
  const digits=(whole+frac).replace(/^-?0*/,'')
  if(!digits) return '0'
  const significant=digits.replace(/0+$/,'')
  return (base.startsWith('-')?'-':'')+significant+'e'+(power+places+digits.length-significant.length)
}
function tokenRate(value) {
  checkAmount(value)
  const exact=decimal(String(value),6), result=Number(exact)
  assert(Number.isFinite(result) && decimal(String(result))===exact,'每百万 Token 单价换算损失精度')
  return result
}

// 原生解析器检查完整语法，但会覆盖重名键并把数字舍入后再交给业务层。
// 从相同的原文独立核验键和数字。字符串内的括号、数字及转义引号不计入扫描。
export function parseCatalogJSON(bytes) {
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  const value=JSON.parse(text)
  const objects=[]
  const tokens=/[{}"]|[-\d][+\-.\deE]*/g
  for(let match; (match=tokens.exec(text));) {
    const raw=match[0]
    if(raw==='{') objects.push(new Set())
    else if(raw==='}') objects.pop()
    else if(raw==='"') {
      let end=tokens.lastIndex
      while(text[end]!=='"') end+=text[end]==='\\'?2:1
      tokens.lastIndex=++end
      while(/\s/.test(text[end])) end++
      const literal=text.slice(match.index,tokens.lastIndex)
      if(text[end]!==':' && !literal.includes('\\u')) continue
      const key=JSON.parse(literal)
      assert(key.isWellFormed(),'字符串中存在未配对的 Unicode 代理项')
      if(text[end]!==':') continue
      const keys=objects.at(-1)
      assert(!keys.has(key),'目录 JSON 包含重复字段')
      keys.add(key)
    } else {
      const n=Number(raw)
      assert(Number.isFinite(n) && decimal(raw)===decimal(String(n)),'目录数字损失精度')
    }
  }
  return value
}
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
function simpleBilling(billing) {
  if(billing===undefined) return true
  if(optionalFields(billing,['owner','priority','thinkingToggle'])) return false
  const text=v=>typeof v==='string' && v.length>0 && v.trim()===v
  const {owner,priority,thinkingToggle}=billing
  return (owner===undefined || text(owner)) && (priority===undefined || Number.isSafeInteger(priority)) &&
    (thinkingToggle===undefined || !optionalFields(thinkingToggle,['param','value']) &&
      text(thinkingToggle.param) && typeof thinkingToggle.value==='boolean')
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
function checkAmount(value) {
  assert(Number.isFinite(value) && value >= 0, 'invalid rate')
}
// 分辨率只改变每秒或每图费率，不改变计量单位。raw 保留上游原值，不能把
// per_image_token 误当作每图，也不能把缺少可换算字段的报价默认为每百万 Token。
function quoteUnit(cost, raw = {}) {
  const units = new Set()
  for (const key of Object.keys(cost)) {
    if (costs.has(key) || ['input_audio','output_audio','reasoning'].includes(key)) units.add('million_tokens')
    else if (/^per_second(?:_\d+[pk])?$/i.test(key)) units.add('per_second')
    else if (/^per_image(?:_\d+[pk])?$/i.test(key)) units.add('per_image')
    else if (['per_10k_chars','per_character','per_text_message','per_query'].includes(key)) units.add(key)
    else if (key.startsWith('per_')) units.add('unknown')
  }
  assert(plain(raw))
  for (const [key,value] of Object.entries(raw)) {
    // 搜索按上下文档位收取查询费，地图按统一单价收取。不能用 Token 单价
    // 代替额外费用，也不能直接把整个档位对象当成一个数值。
    if (key === 'search_context_cost_per_query') {
      assert(plain(value) && Object.keys(value).length > 0, 'invalid query rates')
      const tiers = Object.values(value)
      tiers.forEach(checkAmount)
      if (tiers.some(v=>v>0)) units.add('per_query')
      continue
    }
    if (/^(?:(?:input|output)_cost_per_(?:(?:audio|image|video|reasoning|text)_)?token|cache_(?:read|creation)_input_(?:(?:audio|image|video|reasoning|text)_)?token_cost)(?:_|$)/.test(key)) {
      checkAmount(value)
      units.add('million_tokens')
      continue
    }
    const match = /^(?:input|output)_cost_(per_(?:second|image|10k_chars|character|text_message|query))(?:_\d+[pk])?$/i.exec(key)
    const unit = key === 'google_maps_grounding_cost_per_query' ? 'per_query' :
      key === 'input_cost_per_video_per_second' ? 'per_second' : match?.[1].toLowerCase()
    if (unit) {
      checkAmount(value)
      if (unit !== 'per_query' || value > 0) units.add(unit)
    }
  }
  return units.size > 1 ? 'mixed' : [...units][0] ?? 'unknown'
}
function checkRate(cost) {
  assert(plain(cost))
  for(const k of Object.keys(cost)) {
    if(costs.has(k) || /^per_(?:image|second|10k_chars|character|text_message|query)(?:_\d+[pk])?$/i.test(k)) {
      checkAmount(cost[k])
    }
  }
}
function eligibleQuote(q, info, today, vendor) {
  if (!['metadata','sub2api','curated'].includes(q.source) || !plain(vendor) ||
      info.billing!==undefined || (q.source==='metadata' ? !simpleBilling(vendor.billing) : vendor.billing!==undefined) ||
      vendor.id !== undefined && vendor.id !== q.vendor || info.id !== undefined && info.id !== q.model ||
      [vendor,info].some(x=>x.currency!==undefined && x.currency!=='USD' || x.subscription!==undefined && x.subscription!==false) ||
      info.type !== undefined && info.type!=='chat' || q.modes!==undefined) return false
  if(q.source==='sub2api') {
    if(info.mode!=='chat' || !plain(q.raw) || Object.keys(q.raw).length!==Object.keys(q.cost).length ||
      !Object.entries(q.raw).every(([k,v])=>Object.hasOwn(rates,k) && q.cost[rates[k]]===tokenRate(v))) return false
  } else if(q.raw!==undefined || q.source==='curated' && !/^https:\/\//.test(q.endpoint)) return false
  return q.unit === 'million_tokens' && q.cost.input > 0 && q.cost.output > 0 && q.currency === 'USD' && !q.subscription && !q.complex &&
    Object.keys(q.raw ?? {}).every(k=>Object.hasOwn(rates,k)) &&
    Object.keys(q.cost).every(k=>costs.has(k) || k==='currency' && q.cost.currency==='USD') &&
    (info.status===undefined || ['active','beta'].includes(info.status)) && info.deprecation_date===undefined && effective(info.release_date,today)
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
    const unit = quoteUnit(quote.cost,quote.raw)
    const eligible = eligibleQuote({...quote,model:id,vendor,unit},item,today,vendors[key])
    // currency 属于报价层。保留非标维度，但不让价格解析器把货币代码当作数值费率。
    const cost = Object.fromEntries(Object.entries(quote.cost).filter(([k])=>k!=='currency'))
    prices.push({model:id,vendor,unit,...quote,cost,eligible})
  }
  for (const [vendor,p] of Object.entries(ordered(meta))) {
    checkID(vendor)
    assert(plain(p) && plain(p.models))
    vendors['metadata/'+vendor] = pick(p,['id','name','api','doc','subscription','currency','billing'])
    const vendorComplex = p.id!==undefined && p.id!==vendor || unknown(p,vendorFields).length>0 || !simpleBilling(p.billing)
    for (const [id,m] of Object.entries(ordered(p.models))) {
      assert(plain(m))
      const cost=m.cost ?? {}
      assert(plain(cost))
      const currencies=[cost.currency,m.currency,p.currency].filter(c=>c!==undefined)
      const fields=unknown(m,modelFields)
      add(id,vendor,pick(m,['id','currency','subscription','name','limit','status','release_date','family','type']),pick(m,['modalities','tool_call','reasoning','structured_output','attachment']),{
        source:'metadata',endpoint:m.provider?.api ?? p.api ?? '',subscription:hasSubscription(p,m),
        currency:currencies.length ? currencies[0] : 'USD',cost,
        complex:vendorComplex || m.id!==undefined && m.id!==id || new Set(currencies).size>1 || fields.length>0 ||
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
    add(id,vendor,pick(m,['mode','currency','subscription','max_input_tokens','max_output_tokens','successor_model','deprecation_date']),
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
    checkRate(q.cost)
    assert.equal(q.unit,quoteUnit(q.cost,q.raw),'报价单位与计价维度不符')
    assert(typeof q.complex==='boolean' && typeof q.subscription==='boolean')
    assert.equal(q.eligible,eligibleQuote(q,info,today,vendors[info.vendor]))
  }
  assert.equal(offers.size,0)
  for(const [a,b] of Object.entries(aliases)) assert(!Object.hasOwn(models,a) && Object.hasOwn(models,b) && !Object.hasOwn(aliases,b))
}
async function get(url,auth=false,raw=false) {
  const headers = raw ? {Accept:'application/vnd.github.raw+json'} : {}
  if (auth && process.env.GH_TOKEN) headers.Authorization = 'Bearer '+process.env.GH_TOKEN
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000),headers})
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
// Raw 出站不可用时仍读取同一个提交的原始文件。传输失败才切换，摘要、结构等校验失败直接中止。
export async function pinnedFile(repo,rev,path,read=get) {
  assert(/^[a-f0-9]{40}$/.test(rev))
  assert(sources.some(([r,p])=>repo===r && (path===p || path===p.replace(/json$/,'sha256'))))
  try {
    return await read('https://raw.githubusercontent.com/'+repo+'/'+rev+'/'+path)
  } catch (err) {
    if (err.code === 'ERR_ASSERTION') throw err
    return read('https://api.github.com/repos/'+repo+'/contents/'+path+'?ref='+rev,true,true)
  }
}
async function source(repo,path) {
  const rev=JSON.parse(await get('https://api.github.com/repos/'+repo+'/commits/HEAD',true)).sha
  assert(/^[a-f0-9]{40}$/.test(rev))
  const bytes=await pinnedFile(repo,rev,path)
  if(repo.startsWith('Wei-Shaw/')) assert.equal(sha(bytes),(await pinnedFile(repo,rev,path.replace(/json$/,'sha256'))).toString().trim().split(/\s/)[0])
  return [{repo,rev,path,sha256:sha(bytes)},parseCatalogJSON(bytes)]
}

export function verifySnapshot(version,read,publicKey) {
  assert(/^\d{13}$/.test(version))
  const bytes=read('manifest.json')
  const sig=Buffer.from(read('manifest.sig').toString().trim(),'base64')
  assert(bytes.length<=16384 && verify(null,bytes,publicKey,sig),'invalid signature')
  const manifest=parseCatalogJSON(bytes)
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
    parseCatalogJSON(data)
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

// 历史快照只验证来源及完整性。待发布版本还要从磁盘重新核对指针、
// 每条报价和文件间的引用关系，不能把签名成功当作业务数据校验通过。
export function verifyPublication(read,publicKey,now=Date.now()) {
  const pointer=read('latest.json')
  assert(pointer.length<=512,'目录指针过大')
  const {version,checked,signature}=parseCatalogJSON(pointer)
  assert(typeof version==='string' && /^\d{13}$/.test(version) && Number.isSafeInteger(checked))
  assert(checked>=Number(version) && checked<=now+5*60000 && checked>=now-24*3600000,'目录指针时间无效')
  const body=Buffer.from('BitSou-Models/v1\n'+version+'\n'+checked+'\n')
  assert(verify(null,body,publicKey,Buffer.from(signature,'base64')),'目录指针签名错误')
  const payload={}
  const manifest=verifySnapshot(version,name=>{
    const bytes=read(version+'/'+name)
    payload[name]=bytes
    return bytes
  },publicKey)
  const data=Object.fromEntries(payloadNames.map(k=>[k,parseCatalogJSON(payload[k+'.json'])]))
  validate(data,new Date(Number(version)).toISOString().slice(0,10))
  const counts=[Object.keys(data.vendors).filter(k=>k.startsWith('metadata/')).length,
    data.prices.filter(q=>q.source==='sub2api').length,data.prices.length,Object.keys(data.models).length]
  assert.deepEqual(counts,manifest.counts,'目录计数与清单不一致')
  return {version,checked,counts,eligible:data.prices.filter(q=>q.eligible).length}
}

async function main() {
  const [[a,meta],[b,sub]]=await Promise.all(sources.map(args=>source(...args)))
  const today=new Date().toISOString().slice(0,10)
  const data=normalize(meta,sub,parseCatalogJSON(fs.readFileSync('curated.json')),today)
  const files={}, payload={}
  for(const k of payloadNames) {
    const name=k+'.json', bytes=encode(data[k])
    assert(bytes.length<=8*1024*1024,'oversized '+name)
    files[name]={sha256:sha(bytes),size:bytes.length}
    payload[name]=bytes
  }
  validate(Object.fromEntries(payloadNames.map(k=>[k,parseCatalogJSON(payload[k+'.json'])])),today)
  const publicKey=fs.readFileSync('catalog.pub')
  const old=fs.existsSync('site/latest.json') ? parseCatalogJSON(fs.readFileSync('site/latest.json')) : null
  const profiles = buildProfiles(data,[a,b],parseCatalogJSON(fs.readFileSync('profiles-reviewed.json')),meta)
  const counts=[Object.keys(meta).length,Object.keys(sub).length,data.prices.length,Object.keys(data.models).length]
  assert(counts[0]>=25 && counts[1]>=200 && counts[2]>=500)
  let last
  if(old) {
    last=verifySnapshot(old.version,name=>fs.readFileSync('site/'+old.version+'/'+name),publicKey)
    assert(counts.every((n,i)=>n>=last.counts[i]*0.9),'来源大幅缩减，需要人工复核')
  }
  if (process.argv.includes('--check')) console.log('资料覆盖', profiles.models.length, profileStats(profiles))
  else publishProfiles(profiles,'site/profiles',process.env.CATALOG_KEY,publicKey)
  if(last && JSON.stringify(last.files)===JSON.stringify(files)) {
    if(!process.argv.includes('--check')) fs.writeFileSync('site/latest.json',signedHead(old.version,Date.now(),process.env.CATALOG_KEY,publicKey))
    return console.log('价格目录无数据变化')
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
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  if(process.argv.includes('--verify-release')) {
    verifyProfiles(path=>fs.readFileSync('site/profiles/'+path),fs.readFileSync('catalog.pub'))
    console.log('待发布目录复核完成',verifyPublication(path=>fs.readFileSync('site/'+path),fs.readFileSync('catalog.pub')))
  } else await main()
}
