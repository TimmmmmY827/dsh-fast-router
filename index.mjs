import {router} from './router.mjs'
import {readFileSync} from 'node:fs'
import {once} from 'node:events'

export const name='fast-router'
export async function apply(ctx){
  const path=process.env.DSH_ROUTER_CONFIG
  if(!path) throw Error('Set DSH_ROUTER_CONFIG to the absolute path of routes.json')
  const config=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))
  const app=router(config)
  ctx.effect(()=>{
    app.server.listen(app.port,'127.0.0.1')
    return ()=>app.stop()
  })
  await once(app.server,'listening')
  void app.refresh()
}
