#!/usr/bin/env node
import {execFileSync} from 'node:child_process'
import {existsSync,readdirSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
const root=fileURLToPath(new URL('../',import.meta.url))
function run(command,args,cwd=root) {
  execFileSync(command,args,{cwd,stdio:'inherit'})
}
run('npm',['--prefix','dsh-cli','run','build'])
run('npm',['--prefix','dsh-cli','test'])
const files=[]
for (const dir of ['core/tests','memory/tests','gateway/tests','dsh-cli/tests','scripts/tests']) {
  if (!existsSync(join(root,dir))) continue
  for (const name of readdirSync(join(root,dir))) if (/\.(test|e2e)\.mjs$/.test(name)) files.push(`${dir}/${name}`)
}
run(process.execPath,['--test','--test-concurrency=2','--test-timeout=120000',...files.sort()])
if (process.argv.includes('--mobile')) {
  run('flutter',['analyze','--no-pub'],join(root,'app/mobile'))
  run('flutter',['test','--no-pub'],join(root,'app/mobile'))
}
