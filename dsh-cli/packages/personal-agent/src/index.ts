import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from './main-conversation.ts'
import { respond } from './immediate-response.ts'
import { taskModel } from './task-reasoning.ts'
import { registerPresent, registerReply, registerInboxEvent, registerTaskCheckpoint } from './present.ts'
import { installUsageAccounting } from './models/usage.ts'
import { completeModelText } from './models/complete.ts'

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never

declare module '@deepseek-ai/cordis' {
  interface Context { personalAgent: PersonalAgent }
}
/** Default product behavior. The runner owns execution; this plugin owns domain policy/tools. */
export default class PersonalAgent extends Service {
  static inject = ['agents', 'tools', 'llm', 'systemPrompt', 'workingDirectory', 'productTools', 'agentDefaultModel']
  constructor(ctx: Context) { super(ctx, 'personalAgent'); installUsageAccounting(ctx) }
  respond = (...args: Tail<Parameters<typeof respond>>) => respond(this.ctx, ...args)
  taskModel = (...args: Tail<Parameters<typeof taskModel>>) => taskModel(this.ctx, ...args)
  registerPresent = (...args: Tail<Parameters<typeof registerPresent>>) => registerPresent(this.ctx, ...args)
  registerReply = (...args: Tail<Parameters<typeof registerReply>>) => registerReply(this.ctx, ...args)
  registerInboxEvent = (...args: Tail<Parameters<typeof registerInboxEvent>>) => registerInboxEvent(this.ctx, ...args)
  registerTaskCheckpoint = (...args: Tail<Parameters<typeof registerTaskCheckpoint>>) => registerTaskCheckpoint(this.ctx, ...args)
  completeModelText = (...args: Tail<Parameters<typeof completeModelText>>) => completeModelText(this.ctx, ...args)
}
