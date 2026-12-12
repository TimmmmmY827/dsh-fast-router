import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {router} from './router.mjs'

async function listen(server){
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return 'http://127.0.0.1:'+server.address().port
}
test('local DSH routing',async t=>{
  const calls=[]
  const upstream=http.createServer(async(req,res)=>{
    let raw=''
    for await(const b of req) raw+=b
    const body=JSON.parse(raw)
    const m=body.model, prompt=body.messages.at(-1).content
    calls.push([m,prompt,req.headers.authorization])
    if(prompt==='fail' && m==='b'){res.writeHead(429);return res.end()}
    if(!body.stream) return res.end(JSON.stringify({choices:[{message:{content:m}}]}))
    res.writeHead(200,{'content-type':'text/event-stream'})
    const send=delta=>res.write('data: '+JSON.stringify({choices:[{delta}]})+'\r\n\r\n')
    send({role:'assistant'})
    if(prompt==='hang'&&m==='b') return
    await delay(m==='a'?120:10)
    send(prompt==='tool'?{tool_calls:[{index:0,id:'call',function:{name:'read',arguments:'{}'}}]}:{content:m})
    if(prompt==='cut') return res.end()
    await delay(m==='a'?90:60)
    send({content:'好'})
    res.end('data: {"choices":[],"usage":{"completion_tokens":15}}\n\ndata: [DONE]\n\n')
  })
  const baseURL=await listen(upstream)
  t.after(()=>{upstream.close();upstream.closeAllConnections()})
  const env={DSH_ROUTER_KEY:'1234567890123456',A:'keyA',B:'keyB'}
  const routes=['a','b'].map(id=>({id,model:id,baseURL,apiKeyEnv:id.toUpperCase()}))
  const app=router({routes,firstMs:600,cooldownMs:300},env)
  const url=await listen(app.server)
  t.after(()=>app.stop())
  const headers={authorization:'Bearer '+env.DSH_ROUTER_KEY}
  const ask=(content,stream=true)=>fetch(url+'/v1/chat/completions',{headers,method:'POST',body:JSON.stringify({model:'auto',stream,messages:[{role:'user',content}]})})
  await t.test('auth',async()=>assert.equal((await fetch(url+'/status')).status,401))
  await t.test('parallel fixed probes, faster route, single business request',async()=>{
    const reply=await (await ask('hello')).text()
    assert.match(reply,/好/)
    assert.equal(calls.length,3)
    assert.deepEqual(calls.at(-1),['b','hello','Bearer keyB'])
    assert.ok(app.status().routes.every(r=>r.tokensPerSecond>0))
  })
  await t.test('tool stream',async()=>assert.match(await (await ask('tool')).text(),/tool_calls/))
  await t.test('non streaming',async()=>assert.equal((await (await ask('json',false)).json()).choices[0].message.content,'b'))
  await t.test('429 fallback and cooldown',async()=>{
    await (await ask('fail')).text()
    assert.deepEqual(calls.slice(-2).map(x=>x[0]),['b','a'])
    assert.deepEqual(app.status().order,['a'])
    await delay(350)
  })
  await t.test('empty role cannot bypass timeout',async()=>{
    await (await ask('hang')).text()
    assert.deepEqual(calls.slice(-2).map(x=>x[0]),['b','a'])
    await delay(700)
  })
  await t.test('no retry after first content',async()=>{
    await assert.rejects(async()=> (await ask('cut')).text())
    assert.equal(calls.filter(x=>x[1]==='cut').length,1)
  })
})
