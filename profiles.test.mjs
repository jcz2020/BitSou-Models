import { test } from 'node:test'
import { pinnedFile } from './catalog.mjs'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { buildProfiles, profileStats, publishProfiles, verifyProfiles } from './profiles.mjs'

test('资料独立签名、同版巡检与来源证据', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bitsou-profiles-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const snapshot = 'site/1798514636465/'
  const load = key=>JSON.parse(fs.readFileSync(snapshot+key+'.json'))
  const doc = buildProfiles({models:load('models'), capabilities:load('capabilities')},load('manifest').sources,JSON.parse(fs.readFileSync('profiles-reviewed.json')))
  const {privateKey,publicKey}=generateKeyPairSync('ed25519')
  const now=Date.now()
  const h=publishProfiles(doc,dir,privateKey,publicKey,now)
  const read = p=>fs.readFileSync(dir+'/'+p)
  assert.equal(verifyProfiles(read,publicKey,now).head.version,h.version)
  assert.equal(publishProfiles(doc,dir,privateKey,publicKey,now+1).version,h.version)
  assert.throws(()=>verifyProfiles(read,publicKey,now+2*86400000))
  assert.throws(()=>verifyProfiles(file=>file==='latest.json'?read(file):Buffer.alloc(h.size),publicKey))
  assert.throws(()=>publishProfiles({...doc,models:[]},dir,privateKey,publicKey))
  const row = doc.models.find(m=>m.id==='gpt-4.1')
  assert.equal(row.claims[0].fields.vendor,'OpenAI')
  assert(!JSON.stringify(doc.models).includes('input_cost_per_token'))
  row.claims[0].fields.description='资料变更'
  assert.notEqual(publishProfiles(doc,dir,privateKey,publicKey,now+2).version,h.version)
})

test('模型资料独立于报价，拒绝来源证据缺失并保留区域差异', () => {
  const sources = JSON.parse(fs.readFileSync('site/1798514636465/manifest.json')).sources
  const input = {
    models: {m: [{vendor:'metadata/a',limit:{context:10}}, {vendor:'metadata/b',limit:{context:20}}]},
    capabilities: {m: [{vendor:'metadata/a', tool_call:false},{vendor:'metadata/b'}]}
  }
  const reviewed = {novel:{url:'https://example.org/docs/novel',fields:{name:'新模型'}}}
  const doc = buildProfiles(input,sources,reviewed)
  assert.deepEqual(profileStats(doc).conflicts, {context_length:1})
  assert.equal(doc.models[0].claims[0].fields.tools,false)
  assert.equal(doc.models[1].id,'novel')
  assert(!Object.hasOwn(input.models,'novel'))
  assert.throws(()=>buildProfiles(input,[sources[0],sources[0]],reviewed))
  assert.throws(()=>buildProfiles(input,sources.map(s=>({...s,sha256:''})),reviewed))
  assert.throws(()=>buildProfiles(input,sources,{m:{url:'',fields:{name:'无依据'}}}))
  assert.throws(()=>buildProfiles(input,sources,{m:{url:reviewed.novel.url,fields:{price:1}}}))
})

test('Raw 不可用时读取同一提交，不向 Raw 发送令牌', async () => {
  const repo = 'basellm/llm-metadata', rev = 'c'.repeat(40), file = 'dist/api/all.json'
  const calls = []
  const read = async (...args) => {
    calls.push(args)
    if (calls.length === 1) throw Error('连接超时')
    return Buffer.from('content')
  }
  assert.equal((await pinnedFile(repo,rev,file,read)).toString(),'content')
  assert.deepEqual(calls,[
    ['https://raw.githubusercontent.com/'+repo+'/'+rev+'/'+file],
    ['https://api.github.com/repos/'+repo+'/contents/'+file+'?ref='+rev,true,true]
  ])
  await assert.rejects(pinnedFile(repo,'main',file,read))
  await assert.rejects(pinnedFile(repo,rev,'other.json',read))
  assert.equal(calls.length,2)
})

test('核对来源与产品系列，代理、相似来源、微调和跨厂商托管均不认作开发商', () => {
  const src = JSON.parse(fs.readFileSync('site/1798833269152/manifest.json')).sources
  const claims = (id, vendor, reviewed={}) => buildProfiles({
    models:{[id]:[{vendor,name:'同名托管'}]}, capabilities:{[id]:[{vendor}]}
  },src,reviewed).models[0].claims
  for (const [id,vendor,expected] of [
    ['claude-opus-4-6','metadata/anthropic','Anthropic'],
    ['gemini-2.5-pro','metadata/google','Google Gemini'],
    ['gpt-4o','sub2api/openai','OpenAI'],
    ['gpt-4o','sub2api/openai-fake'],['gpt-4o','metadata/thinkingmachines'],
    ['openai/gpt-oss-120b:peft:131072','metadata/openai'],
    ['gpt-4oevil','metadata/openai'],['gpt-4o-fine-tuned','metadata/openai'],
    ['claude-opus-4-private','metadata/anthropic'],['gemini-2x-flash','metadata/google'],
    ['gpt-4o-custom','sub2api/openai'],['gemini-2.5-pro','sub2api/vertex_ai'],
    ['DeepSeek-Flash','metadata/minimax'],['claude-opus-4-6','sub2api/openai']
  ]) {
    const [c] = claims(id,vendor)
    assert.equal(c.fields.vendor,expected)
    assert.equal(c.source,vendor)
  }
  assert.throws(()=>claims('gpt-4o','metadata/openai',{'gpt-4o':{
    url:'https://developers.openai.com/api/docs/models/gpt-4.1',fields:{vendor:'OpenAI'}
  }}),/开发商依据/)
  assert.throws(()=>claims('gpt-4o','metadata/openai',{'gpt-4o':{
    url:'https://developers.openai.com.example.org/doc',fields:{vendor:'OpenAI'}
  }}),/开发商依据/)
})

test('快照中按字段保留原来源和优先级，生成资料不改价格输入', () => {
  const load = k=>JSON.parse(fs.readFileSync('site/1798833269152/'+k+'.json'))
  const data = {models:load('models'),capabilities:load('capabilities')}
  const before=JSON.stringify(data)
  const doc=buildProfiles(data,load('manifest').sources,JSON.parse(fs.readFileSync('profiles-reviewed.json')))
  const {coverage,conflicts}=profileStats(doc)
  assert.ok(coverage.vendor>200)
  assert.equal(conflicts.vendor,undefined)
  assert.equal(JSON.stringify(data),before)
  const row=id=>doc.models.find(r=>r.id===id).claims
  assert.ok(row('claude-opus-4-6').every(c=>c.fields.vendor==='Anthropic'))
  assert.equal(row('gpt-4.1')[0].source.startsWith('official/'),true)
  assert.ok(row('DeepSeek-Flash').every(c=>!c.fields.vendor))
})
