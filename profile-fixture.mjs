// 固定样本用于跨仓离线验收。只允许创建新目录，临时私钥永不落盘。
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { publishProfiles, buildProfiles } from './profiles.mjs'

const target = process.argv[2]
assert(target, '请指定仓库外的新目录')
const root = fs.realpathSync(path.dirname(path.resolve(target)))
assert(!root.startsWith(fs.realpathSync('.') + path.sep) && root !== fs.realpathSync('.'))
fs.mkdirSync(target, { mode: 0o700 })
const load = file => JSON.parse(fs.readFileSync('site/1798514636465/' + file + '.json'))
const {privateKey, publicKey} = generateKeyPairSync('ed25519')
const doc = buildProfiles({models: load('models'), capabilities: load('capabilities')},
  load('manifest').sources, JSON.parse(fs.readFileSync('profiles-reviewed.json')))
const now = Date.now()
publishProfiles(doc, target, privateKey, publicKey, now)
const entry = doc.models.find(m => m.id === 'gpt-4.1')
entry.claims[0].fields.description = '仅修改简介的第二版测试样本'
publishProfiles(doc, path.join(target,'second'), privateKey, publicKey, now + 1)
fs.writeFileSync(path.join(target,'test.pub'), publicKey.export({format:'der',type:'spki'}).subarray(-32))
