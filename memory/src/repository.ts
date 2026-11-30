import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export function repository(accountDirectory:string) {
  const repo = join(accountDirectory, 'memory.git')
  const head = 'refs/heads/main'
  const identity = { GIT_AUTHOR_NAME:'Dot', GIT_AUTHOR_EMAIL:'dot@localhost', GIT_COMMITTER_NAME:'Dot', GIT_COMMITTER_EMAIL:'dot@localhost' }
  function git(args: string[], input?: string, index?: string) {
    return execFileSync('git', ['--git-dir', repo, ...args], {
      encoding:'utf8', stdio:['pipe','pipe','pipe'], input,
      env:{...process.env,...identity,...(index ? {GIT_INDEX_FILE:index} : {})}
    })
  }
  function ref(name: string) {
    const value = git(['for-each-ref','--format=%(objectname)',name]).trim()
    return value || null
  }
  function init() {
    if (existsSync(repo)) return
    mkdirSync(accountDirectory,{recursive:true,mode:0o700})
    const staging = mkdtempSync(join(accountDirectory,'.memory-init-'))
    try {
      execFileSync('git',['init','--bare','--quiet','--initial-branch=main',staging])
      try { renameSync(staging,repo) } catch (error) { if (!existsSync(repo)) throw error }
    } finally { rmSync(staging,{recursive:true,force:true}) }
  }
  function commitFiles(parent:string|null, files:Map<string,string>, message:string, op:string) {
    const stage = mkdtempSync(join(repo,'edit-'))
    try {
      const index = join(stage,'index')
      if (parent) git(['read-tree',parent],undefined,index)
      for (const [path,content] of files) {
        const blob = git(['hash-object','-w','--stdin'],content).trim()
        git(['update-index','--add','--cacheinfo','100644',blob,path],undefined,index)
      }
      const tree = git(['write-tree'],undefined,index).trim()
      const commit = git(['commit-tree',tree,...(parent?['-p',parent]:[]),'-m',message]).trim()
      try {
        git(['update-ref','--stdin'],(parent?'update '+head+' '+commit+' '+parent:'create '+head+' '+commit)+'\ncreate '+op+' '+commit+'\n')
      } catch (error) {
        const duplicate = ref(op)
        if (duplicate) return duplicate
        if (ref(head)!==parent) throw Error('memory_version_conflict: read the current note before editing')
        throw error
      }
      return commit
    } finally { rmSync(stage,{recursive:true,force:true}) }
  }
  return {git,ref,init,head,repo,commitFiles,current:()=>existsSync(repo)?ref(head):null}
}
