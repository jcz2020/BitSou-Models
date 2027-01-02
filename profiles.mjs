import { createHash, sign, verify } from 'node:crypto'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import {developerCandidate, validVendorClaim} from './profile-vendors.mjs'

const digest = b => createHash('sha256').update(b).digest('hex')
const encode = v => Buffer.from(JSON.stringify(v) + '\n')
const validID = id => typeof id === 'string' && id.trim() === id && id.length && id.length <= 256 && !/[\x00-\x1f\x7f]/.test(id)
const text = v => typeof v === 'string' && v.trim() ? v.trim() : undefined
const positive = v => Number.isSafeInteger(v) && v > 0 && v <= 2147483647 ? v : undefined
const boolean = v => typeof v === 'boolean' ? v : undefined
const list = a => Array.isArray(a) && a.length && a.every(text) ? [...new Set(a)].sort() : undefined
const clean = v => Object.fromEntries(Object.entries(v).filter(([,x]) => x !== undefined))

// 保留每个来源的身份，客户端在仅官方模式下仍能排除第三方的开发商声明。
export function buildProfiles(data, sources, reviewed = {}, metadata = {}) {
  const models = []
  for (const id of [...new Set([...Object.keys(data.models), ...Object.keys(reviewed)])].sort()) {
    assert(validID(id))
    const claims = []
    for (const [i, m] of (Object.hasOwn(data.models, id) ? data.models[id] : []).entries()) {
      if (m.id && m.id !== id) continue
      const c = data.capabilities[id]?.[i] ?? {}
      assert(!c.vendor || c.vendor === m.vendor)
      const raw = m.vendor.startsWith('metadata/') ? metadata[m.vendor.slice(9)]?.models?.[id] : null
      const input = list(c.modalities?.input ?? c.supported_input_modalities)
      const fields = clean({
        vendor: developerCandidate(m.vendor,id),
        name: text(m.name), description: text(raw?.description),
        context_length: positive(m.limit?.context),
        max_input: positive(m.limit?.input ?? m.max_input_tokens),
        max_tokens: positive(m.limit?.output ?? m.max_output_tokens),
        input_modalities: input, output_modalities: list(c.modalities?.output ?? c.supported_output_modalities),
        tools: boolean(c.tool_call ?? c.supports_function_calling),
        reasoning: boolean(c.reasoning ?? c.supports_reasoning),
        vision: boolean(c.supports_vision) ?? (input?.includes('image') ? true : undefined),
        tags: list([m.family])
      })
      if (Object.keys(fields).length) claims.push({source: m.vendor, fields})
    }
    if (Object.hasOwn(reviewed,id)) {
      const {url, fields} = reviewed[id]
      assert(/^https:\/\/[^\s]+$/.test(url))
      claims.unshift({source: 'official/' + url, fields: {...fields, support_url: [url]}})
    }
    models.push({id, claims})
  }
  const doc = {schema: 1, sources, models}
  validate(doc)
  return doc
}

const signedBytes = h => Buffer.from('BitSou-Profiles/v1\n' + [h.version,h.checked,h.size,h.sha256,''].join('\n'))
function validate(doc) {
  assert(doc.schema === 1 && doc.models.length > 0 && doc.sources.length >= 2)
  assert.deepEqual(doc.sources.map(src => src.repo), ['basellm/llm-metadata', 'Wei-Shaw/model-price-repo'])
  for (const src of doc.sources) assert(src.path && /^[a-f0-9]{40}$/.test(src.rev) && /^[a-f0-9]{64}$/.test(src.sha256))
  const seen = new Set()
  for (const {id,claims} of doc.models) {
    assert(validID(id) && !seen.has(id) && Array.isArray(claims))
    seen.add(id)
    for (const {source,fields} of claims) {
      assert(/^(metadata|sub2api|curated)\/.+|^official\/https:\/\/[^\s]+$/.test(source))
      for (const [k,v] of Object.entries(fields)) {
        if (k==='vendor') assert(text(v) && validVendorClaim(source,id,v), '开发商依据不匹配 '+id)
        else if (['name','description','icon'].includes(k)) assert(text(v) && v.length <= 8192)
        else if (['max_input','max_tokens','context_length'].includes(k)) assert(positive(v))
        else if (['tools','reasoning','vision'].includes(k)) assert.equal(typeof v, 'boolean')
        else {
          assert(['tags','support_url','input_modalities','output_modalities'].includes(k) && list(v))
          if (k === 'support_url') assert(v.every(link => /^https:\/\/[^\s]+$/.test(link)))
        }
      }
    }
  }
}
export function verifyProfiles(read, key, now = Date.now(), historical = false) {
  const h = JSON.parse(read('latest.json'))
  assert(/^\d{13}$/.test(h.version) && Number.isSafeInteger(h.checked) && h.checked >= Number(h.version))
  assert(h.checked <= now + 300000 && (historical || h.checked >= now - 86400000))
  assert(verify(null,signedBytes(h),key,Buffer.from(h.signature,'base64')))
  const bytes = read(h.version + '.json')
  assert(bytes.length === h.size && h.size <= 8*1024*1024 && digest(bytes) === h.sha256)
  const doc = JSON.parse(bytes)
  validate(doc)
  return {head:h,doc}
}
// 统计每个字段有多少个模型有候选值，以及其中有多少个存在最高优先级的冲突。
export function profileStats(doc) {
  const coverage = {}, conflicts = {}
  for (const row of doc.models) {
    const selected = new Map()
    for (const {source,fields} of row.claims) {
      const rank = source.startsWith('official/') ? 3 : source.startsWith('curated/') ? 2 : 1
      for (const [field,value] of Object.entries(fields)) {
        const current = selected.get(field)
        if (!current || rank > current.rank) selected.set(field, {rank,values:new Set()})
        if (rank === selected.get(field).rank) selected.get(field).values.add(JSON.stringify(value))
      }
    }
    for (const [field,{values}] of selected) {
      coverage[field] = (coverage[field] || 0) + 1
      if (values.size > 1) conflicts[field] = (conflicts[field] || 0) + 1
    }
  }
  return {coverage, conflicts}
}

export function publishProfiles(doc, dir, privateKey, publicKey, now = Date.now()) {
  validate(doc)
  const read = name => fs.readFileSync(dir + '/' + name)
  const old = fs.existsSync(dir+'/latest.json') && verifyProfiles(read,publicKey,now,true)
  if (old) assert(doc.models.length >= old.doc.models.length * .9, '资料异常缩减')
  const bytes = encode(doc)
  const sha256 = digest(bytes)
  const same = old && old.head.sha256 === sha256
  const version = same ? old.head.version : String(now)
  assert(bytes.length <= 8*1024*1024 && (!old || now >= old.head.checked && (same || version > old.head.version)))
  const h = {version,checked:now,size:bytes.length,sha256}
  h.signature = sign(null,signedBytes(h),privateKey).toString('base64')
  const head = encode(h)
  verifyProfiles(name => name === 'latest.json' ? head : bytes,publicKey,now)
  fs.mkdirSync(dir,{recursive:true})
  if (!same) fs.writeFileSync(dir+'/'+version+'.json',bytes,{flag:'wx'})
  fs.writeFileSync(dir+'/latest.tmp',head)
  fs.renameSync(dir+'/latest.tmp',dir+'/latest.json')
  const {doc: verified} = verifyProfiles(read,publicKey,now)
  console.log('资料覆盖', version, verified.models.length, profileStats(verified))
  return h
}
