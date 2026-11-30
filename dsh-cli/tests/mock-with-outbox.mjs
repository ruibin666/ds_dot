import {once} from 'node:events'
import {createServer} from 'node:http'
import {startMockLlmServer} from '@deepseek-ai/dsh-llm-mock-server'

export async function startMockWithOutbox(options, reply = 'ack'){
  const model=await startMockLlmServer(options)
  const outbox=await startMockLlmServer({sequence:['tool_call_success'],repeatLast:true,toolName:'send_message',toolArguments:JSON.stringify({messages:[reply]})})
  const proxy=createServer(async(req,res)=>{
    try {
      const chunks=[]
      for await(const chunk of req) chunks.push(chunk)
      const body=Buffer.concat(chunks),tools=JSON.parse(body).tools
      const composer=tools?.length && tools.every(tool=>['compose_reply','keep_internal','send_message'].includes(tool.name ?? tool.function?.name))
      const upstream=await fetch(new URL(req.url,composer?outbox.baseURL:model.baseURL),{method:'POST',headers:{'content-type':'application/json'},body})
      res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')})
      res.end(Buffer.from(await upstream.arrayBuffer()))
    }catch{res.destroy()}
  })
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening')
  return {baseURL:'http://127.0.0.1:'+proxy.address().port,get requests(){return model.requests},
    async close(){
      proxy.closeAllConnections()
      await new Promise(resolve=>proxy.close(resolve))
      await Promise.all([outbox.close(),model.close()])
    }}
}
