import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'

for (const scenario of ['missing pin','debuggable','wrong certificate','debug certificate']) {
  test('release rejects '+scenario+' before signing or copying an APK', t => {
    const dir=mkdtempSync(join(tmpdir(),'release-validation-'))
    t.after(()=>rmSync(dir,{recursive:true,force:true}))
    writeFileSync(join(dir,'release-info.json'),'{}')
    writeFileSync(join(dir,'manifest.json'),JSON.stringify({payload:Buffer.from('{}').toString('base64')}))
    const aapt=join(dir,'aapt'), signer=join(dir,'apksigner')
    writeFileSync(aapt,'#!/bin/sh\nprintf "%s\\n" '+JSON.stringify(scenario==='debuggable'?'application-debuggable':'package: test')+'\n',{mode:0o700})
    writeFileSync(signer,'#!/bin/sh\nprintf "%s\\n" "Signer #1 certificate SHA-256 digest: '+(scenario==='wrong certificate'?'b':'a').repeat(64)+'" "Signer #1 certificate DN: CN='+(scenario==='debug certificate'?'Android Debug':'Production')+'"\n',{mode:0o700})
    const env={...process.env,DS_DOT_ANDROID_CERT_SHA256:scenario==='missing pin'?'':'a'.repeat(64)}
    const result=spawnSync(process.execPath,['scripts/release-android-kernel.mjs','attach-apk','--dir',dir,'--aapt',aapt,'--apksigner',signer],{env,encoding:'utf8'})
    assert.notEqual(result.status,0)
    assert.match(result.stderr,scenario==='missing pin'?/Set DS_DOT_ANDROID_CERT_SHA256/:scenario==='debuggable'?/Debuggable APK/:/production certificate/)
  })
}
