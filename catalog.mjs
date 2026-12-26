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
const checkID = id => assert(typeof id === 'string' && id.length && id.length <= 256 && !/[\x00-\x1f]/.test(id))
const rates = {input_cost_per_token:'input',output_cost_per_token:'output',cache_read_input_token_cost:'cache_read',cache_creation_input_token_cost:'cache_write'}
const costs = new Set(['input','output','cache_read','cache_write'])
const tokenRate = n => typeof n === 'number' ? Number((n * 1e6).toPrecision(14)) : null

export function normalize(meta, sub, extras) {
  const models = Object.create(null), vendors = Object.create(null), capabilities = Object.create(null), prices = []
  function add(id, vendor, item, capability, quote) {
    checkID(id); checkID(vendor)
    const key = quote.source + '/' + vendor
    ;(models[id] ??= []).push({vendor:key,...item})
    ;(capabilities[id] ??= []).push({vendor:key,...capability})
    const c = quote.cost
    for(const k of costs) if(Object.hasOwn(c,k)) assert(Number.isFinite(c[k]) && c[k] >= 0, id+' invalid rate')
    const complete = ['input','output'].every(k=>Object.hasOwn(c,k)) && (c.input>0 || c.output>0)
    const eligible = Boolean(complete && quote.currency==='USD' && !quote.subscription && !quote.complex &&
      Object.keys(c).every(k=>costs.has(k)) && item.status !== 'deprecated' && !item.deprecation_date)
    prices.push({model:id,vendor,unit:'million_tokens',...quote,eligible})
  }
  for (const [vendor,p] of Object.entries(ordered(meta))) {
    assert(plain(p.models))
    vendors['metadata/'+vendor] = pick(p,['name','api','doc','subscription'])
    for (const [id,m] of Object.entries(ordered(p.models))) {
      const cost=m.cost ?? {}
      assert(plain(cost))
      add(id,vendor,pick(m,['name','limit','status','release_date','family']),pick(m,['modalities','tool_call','reasoning','structured_output','attachment']),{
        source:'metadata', endpoint:p.api||'',subscription:p.subscription===true,currency:cost.currency||'USD',
        cost,complex:!!m.experimental?.modes, modes:m.experimental?.modes
      })
    }
  }
  for (const [id,m] of Object.entries(ordered(sub))) {
    const vendor=m.litellm_provider
    checkID(vendor)
    vendors['sub2api/'+vendor]={name:vendor}
    const dimensions = Object.keys(m).filter(k=>/cost|price|effective|scheduled|multiplier|billing|future/.test(k))
    const raw = pick(m,dimensions)
    const cost = Object.fromEntries(Object.entries(rates).filter(([k])=>Object.hasOwn(m,k)).map(([k,v])=>[v,tokenRate(m[k])]))
    add(id,vendor,pick(m,['mode','max_input_tokens','max_output_tokens','successor_model','deprecation_date']),
      pick(m,Object.keys(m).filter(k=>/^support/.test(k))),{
        source:'sub2api',endpoint:m.source||'',subscription:false,currency:m.currency||'USD',cost,raw,
        complex:m.mode!=='chat' || dimensions.some(k=>!Object.hasOwn(rates,k))
      })
  }
  for (const entry of extras.models) {
    const {id,vendor,info,capability,cost}=entry
    assert(plain(cost) && entry.evidence)
    vendors['curated/'+vendor]={name:vendor}
    add(id,vendor,info,capability,{source:'curated',endpoint:entry.evidence,currency:entry.currency,subscription:false,cost})
  }
  for(const [a,b] of Object.entries(extras.aliases)) {
    checkID(a); checkID(b); assert(models[b] && !Object.hasOwn(extras.aliases,b))
  }
  return {models:ordered(models),vendors:ordered(vendors),capabilities:ordered(capabilities),prices,aliases:ordered(extras.aliases)}
}

async function get(url,auth=false) {
  const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000),
    headers:auth && process.env.GH_TOKEN ? {Authorization:'Bearer '+process.env.GH_TOKEN}:{}})
  if(!res.ok) throw Error(url+' '+res.status)
  const data=Buffer.from(await res.arrayBuffer())
  assert(data.length>0 && data.length<32*1024*1024)
  return data
}

async function source(repo,path) {
  const rev=JSON.parse(await get('https://api.github.com/repos/'+repo+'/commits/HEAD',true)).sha
  assert(/^[a-f0-9]{40}$/.test(rev))
  const url='https://raw.githubusercontent.com/'+repo+'/'+rev+'/'+path
  const bytes=await get(url)
  if(repo.startsWith('Wei-Shaw/')) assert.equal(sha(bytes),(await get(url.replace(/json$/,'sha256'))).toString().trim().split(/\s/)[0])
  return [{repo,rev,path,sha256:sha(bytes)},JSON.parse(bytes)]
}

async function main() {
  const [[a,meta],[b,sub]]=await Promise.all([source('basellm/llm-metadata','dist/api/all.json'),
    source('Wei-Shaw/model-price-repo','model_prices_and_context_window.json')])
  const data=normalize(meta,sub,JSON.parse(fs.readFileSync('curated.json')))
  const files={}, payload={}
  for(const [k,v] of Object.entries(data)) {
    const name=k+'.json', bytes=encode(v)
    files[name]={sha256:sha(bytes),size:bytes.length}
    payload[name]=bytes
  }
  const old=fs.existsSync('site/latest.json') ? JSON.parse(fs.readFileSync('site/latest.json')) : null
  const counts=[Object.keys(meta).length,Object.keys(sub).length,data.prices.length,Object.keys(data.models).length]
  assert(counts[0]>=25 && counts[1]>=200 && counts[2]>=500)
  if(old) {
    assert(/^\d{13}$/.test(old.version))
    const last=JSON.parse(fs.readFileSync('site/'+old.version+'/manifest.json'))
    assert(counts.every((n,i)=>n>=last.counts[i]*0.9),'来源大幅缩减，需要人工复核')
    if(JSON.stringify(last.files)===JSON.stringify(files)) return console.log('无数据变化')
  }
  const version=String(Date.now())
  assert(!old || version>old.version)
  const manifest=encode({schema:1,version,sources:[a,b],counts,files})
  console.log({counts,eligible:data.prices.filter(p=>p.eligible).length,version})
  if(process.argv.includes('--check')) return
  const sig=sign(null,manifest,process.env.CATALOG_KEY)
  assert(verify(null,manifest,fs.readFileSync('catalog.pub'),sig))
  const dir='site/'+version
  fs.mkdirSync('site',{recursive:true})
  fs.mkdirSync(dir)
  for (const [name,bytes] of Object.entries(payload)) fs.writeFileSync(dir+'/'+name,bytes)
  fs.writeFileSync(dir+'/manifest.json',manifest)
  fs.writeFileSync(dir+'/manifest.sig',sig.toString('base64')+'\n')
  fs.writeFileSync('site/latest.json',encode({version}))
}
if(process.argv[1]===fileURLToPath(import.meta.url)) await main()
