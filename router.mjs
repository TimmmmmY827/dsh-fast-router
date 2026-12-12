import http from 'node:http'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {once} from 'node:events'
import {performance} from 'node:perf_hooks'

const now = () => performance.now()
const fail = code => { throw Error(code) }
const json = (res,status,data) => {
  res.writeHead(status,{'content-type':'application/json'})
  res.end(JSON.stringify(data))
}
const probe = {messages:[{role:'user',content:'Print numbers 1 through 50 separated by spaces, no explanation.'}],stream:true,max_tokens:64,stream_options:{include_usage:true}}

export function router(config,env=process.env) {
  const c = {port:18761,expectedTokens:512,probeSeconds:600,firstMs:25000,idleMs:60000,cooldownMs:30000,...config}
  for(const k of ['port','expectedTokens','probeSeconds','firstMs','idleMs','cooldownMs'])
    if(!Number.isSafeInteger(c[k]) || c[k]<(k==='probeSeconds'?0:1)) fail('Invalid '+k)
  const key = env.DSH_ROUTER_KEY
  if(!key || key.length<16) fail('Set DSH_ROUTER_KEY (16+ characters)')
  const ids = new Set()
  const routes = c.routes.map(r=>{
    const u=new URL(r.baseURL)
    if(!r.id || ids.has(r.id) || !r.model || u.search || u.hash || u.username || u.password ||
       !(u.protocol==='https:' || (u.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(u.hostname)))) fail('Invalid route '+r.id)
    ids.add(r.id)
    if(!env[r.apiKeyEnv]) fail('Missing '+r.apiKeyEnv)
    return {r,url:r.baseURL.replace(/\/+$/,'')+'/chat/completions',until:0,active:0,errors:0,stats:{}}
  })
  if(!routes.length) fail('Empty routes')
  const ttl=Math.max(180000,c.probeSeconds*2000)
  function update(s,k,value) {
    const prev=s.stats[k]
    s.stats[k]={value:prev && now()-prev.at<ttl ? .55*value+.45*prev.value : value,at:now()}
  }
  function metric(s,k) {
    const x=s.stats[k]
    return x && now()-x.at<ttl ? x.value : null
  }
  function rank(body) {
    const limit=body.max_completion_tokens??body.max_tokens
    const n=Math.min(limit??c.expectedTokens,c.expectedTokens)
    const eligible=routes.filter(s=>s.until<=now() && (!body.tools?.length || s.r.tools!==false)
      && (!limit || !s.r.maxOutput || limit<=s.r.maxOutput))
    const rate=eligible.every(s=>metric(s,'tps')>0)
    const score=s=>(metric(s,'first')??(c.probeSeconds?Infinity:0))+(rate?1000*(n-1)/metric(s,'tps'):0)
    return eligible.sort((a,b)=>score(a)-score(b) || a.active-b.active)
  }
  async function attempt(s,body,res,signal) {
    const control=new AbortController()
    const combined=AbortSignal.any([signal,control.signal])
    const start=now()
    const deadline=res?null:setTimeout(()=>control.abort(),c.firstMs+15000)
    let timer,first,last,tokens,done=false,buffer='',pending='',emitted=false
    const arm=ms=>{clearTimeout(timer);timer=setTimeout(()=>control.abort(),ms)}
    arm(c.firstMs)
    s.active++
    try {
      const upstream=await fetch(s.url,{method:'POST',redirect:'error',signal:combined,
        headers:{authorization:'Bearer '+env[s.r.apiKeyEnv],'content-type':'application/json'},
        body:JSON.stringify({...body,model:s.r.model,...(s.r.streamOptions===false?{stream_options:undefined}:{})})})
      if(!upstream.ok) fail('HTTP_'+upstream.status)
      if(!body.stream){
        const data=await upstream.json()
        if(!data.choices?.[0]?.message || data.error) fail('BAD_RESPONSE')
        json(res,200,data)
      } else {
        for await(const chunk of upstream.body.pipeThrough(new TextDecoderStream())) {
          if(first) arm(c.idleMs)
          buffer+=chunk
          if(buffer.length>8388608) fail('FRAME_LIMIT')
          let sep
          while((sep=/\r?\n\r?\n/.exec(buffer))){
            const frame=buffer.slice(0,sep.index)
            buffer=buffer.slice(sep.index+sep[0].length)
            const payload=frame.split(/\r?\n/).filter(x=>x.startsWith('data:')).map(x=>x.slice(5).trim()).join('\n')
            if(!payload) continue
            if(payload==='[DONE]') {
              if(!first) fail('EMPTY')
              done=true
            } else {
              const data=JSON.parse(payload)
              if(data.error) fail('STREAM_ERROR')
              const choice=data.choices?.[0], d=choice?.delta
              if(choice?.finish_reason==='error') fail('STREAM_ERROR')
              if(d?.content || d?.reasoning_content || d?.reasoning || d?.tool_calls?.length || d?.function_call){
                last=now()
                if(!first){first=last;arm(c.idleMs)}
              }
              if(Number.isFinite(data.usage?.completion_tokens)) tokens=data.usage.completion_tokens
            }
            if(res) {
              pending+=frame+'\n\n'
              if(pending.length>8388608) fail('PREFIX_LIMIT')
              if(first){
                if(!emitted) res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'})
                emitted=true
                if(!res.write(pending)) await once(res,'drain',{signal:combined})
                pending=''
              }
            }
            if(done) break
          }
          if(done) break
        }
        if(!done) fail('TRUNCATED')
        update(s,'first',first-start)
        if(tokens>=8 && last-first>=50) update(s,'tps',1000*(tokens-1)/(last-first))
        res?.end()
      }
      s.errors=0
      return true
    } catch(e) {
      if(!signal.aborted){
        s.errors++
        s.until=now()+c.cooldownMs*Math.min(8,2**(s.errors-1))
        s.lastError=/^HTTP_\d+$/.test(e.message)?e.message:control.signal.aborted?'TIMEOUT':'UPSTREAM_FAILED'
        console.warn(s.r.id,s.lastError)
      }
      if(emitted) res.destroy()
      return false
    } finally {
      clearTimeout(timer)
      clearTimeout(deadline)
      control.abort()
      s.active--
    }
  }
  const lifetime=new AbortController()
  let next=0,warming
  function refresh(){
    if(!c.probeSeconds || now()<next) return warming
    if(!warming) warming=Promise.all(routes.filter(s=>!s.active && s.until<=now()).map(s=>attempt(s,probe,null,lifetime.signal)))
      .finally(()=>{next=now()+c.probeSeconds*1000;warming=null})
    return warming
  }
  const status=()=>({order:rank({}).map(s=>s.r.id),routes:routes.map(s=>({id:s.r.id,model:s.r.model,
    ttftMs:metric(s,'first'),tokensPerSecond:metric(s,'tps'),active:s.active,
    cooldownMs:Math.ceil(Math.max(0,s.until-now())),lastError:s.lastError}))})
  const server=http.createServer(async(req,res)=>{
    const abort=new AbortController()
    res.on('close',()=>abort.abort())
    try {
      if(req.headers.authorization!=='Bearer '+key) return json(res,401,{error:{message:'Unauthorized'}})
      if(req.method==='GET' && req.url==='/status') return json(res,200,status())
      if(req.method==='GET' && req.url==='/v1/models') return json(res,200,{object:'list',data:[{id:'auto',object:'model'}]})
      if(req.method!=='POST'||req.url!=='/v1/chat/completions') return json(res,404,{error:{message:'Unknown path'}})
      const chunks=[]
      let size=0
      for await(const b of req){
        if((size+=b.length)>33554432) return json(res,413,{error:{message:'Body too large'}})
        chunks.push(b)
      }
      const body=JSON.parse(Buffer.concat(chunks))
      if(body.model!=='auto'||!Array.isArray(body.messages)) fail('INVALID')
      const ready=refresh()
      if(!routes.some(s=>metric(s,'first')!==null)) await ready
      const signal=AbortSignal.any([abort.signal,lifetime.signal])
      for(const s of rank(body)){
        if(signal.aborted||res.headersSent||res.destroyed) return
        if(s.until>now()) continue
        console.error('route',s.r.id)
        if(await attempt(s,body,res,signal)) return
      }
      if(!res.headersSent && !res.destroyed) json(res,503,{error:{message:'No available route'}})
    } catch {
      if(!res.headersSent) json(res,400,{error:{message:'Invalid request'}})
      else res.destroy()
    }
  })
  return {server,refresh,status,port:c.port,stop(){lifetime.abort();server.close();server.closeAllConnections()}}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const cfg=JSON.parse(readFileSync(process.argv[2]||'routes.json','utf8').replace(/^\uFEFF/,''))
  const app=router(cfg)
  app.server.listen(app.port,'127.0.0.1',async()=>{
    console.log('fast/auto on 127.0.0.1:'+app.port)
    await app.refresh()
    console.table(app.status().routes)
  })
}


