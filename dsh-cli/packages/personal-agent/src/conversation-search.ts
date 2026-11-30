import { inboxReceiptTime } from './chat-history-budget.ts'

// Search the visible product conversation before the prompt's history budget is applied.
export function searchConversation(history:readonly {role:'assistant'|'user';text:string;received_at?:string}[], args:{
  query?:unknown; role?:unknown; limit?:unknown
}) {
  if(typeof args.query!=='string' || !args.query.trim()) throw new Error('A nonempty search query is required.')
  if(args.role!==undefined && args.role!=='user' && args.role!=='assistant') throw new Error('Invalid speaker.')
  const limit=args.limit??5
  if(typeof limit!=='number' || !Number.isInteger(limit) || limit<1 || limit>20) throw new Error('Limit must be between 1 and 20.')
  const query=args.query.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
  const literal=new RegExp(query,'iu')
  const matches=[]
  for(let i=history.length-1;i>=0;i--){
    const message=history[i]!
    if(args.role && message.role!==args.role) continue
    const index=message.text.search(literal)
    if(index<0) continue
    if(matches.length===limit) return {matches,more:true}
    const start=Math.max(0,index-120), end=Math.min(message.text.length,index+360)
    matches.push({role:message.role,...inboxReceiptTime(message.received_at),excerpt:(start?'…':'')+message.text.slice(start,end)+(end<message.text.length?'…':'')})
  }
  return {matches,more:false}
}
