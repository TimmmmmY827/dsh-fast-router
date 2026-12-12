import {readFileSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
const path=fileURLToPath(new URL('index.mjs',import.meta.url)).replaceAll('\\','/')
let patch=readFileSync(new URL('cordis.patch.yml',import.meta.url),'utf8')
  .replace('name: dsh-fast-router','name: '+JSON.stringify(path))
if(process.argv.includes('--default')) patch=patch.replace(/^# ([- ]+)/gm,'$1')
writeFileSync('fast.yml',patch,{flag:'wx'})
console.log('Created fast.yml')
