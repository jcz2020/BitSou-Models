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
