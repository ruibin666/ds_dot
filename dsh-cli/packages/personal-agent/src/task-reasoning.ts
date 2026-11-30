import { registerCandidateTools } from './memory/candidates.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { BlockAssembler, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, type SessionId } from '@deepseek-ai/dsh-session'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:ds-dot/task-review': {
      run_id: string
      call_id: string
      effort: 'high'
      outcome: 'requested' | 'completed' | 'failed'
    }
  }
}

/** The parent keeps its low selection. Only this evidence-only call gets high. */
export async function taskModel(ctx: Context, selection: ModelSelection, sessionId: SessionId, runId: string): Promise<{ selection: ModelSelection; reviewed?: () => boolean }> {
  registerCandidateTools(ctx, sessionId)
  const model = await ctx.llm.resolveModelInfo(selection.provider, selection.model)
  const supports = (level: string) => model.reasoning?.efforts.some(e => e.id === level)
  if (!supports('low')) return { selection }
  let reviewed = false

  if (supports('high')) {
    ctx.get('systemPrompt')?.section({
      name: 'ds-dot:background-evidence-review',
      order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
      text: context => context.agent?.id === sessionId
        ? 'For this task, check calculations and formatting locally. If credible evidence still gives incompatible answers to a material question after checking scope and dates, call review_conflicting_evidence before choosing or reporting uncertainty. Give the reviewer both source observations. Continue normal execution with the result.'
        : '',
    })
    let used = false
    ctx.tools.register(defineTool({
      name: 'review_conflicting_evidence',
      description: 'Use once per execution when two credible sources conflict and choosing between them would materially change your conclusion. Supply the competing evidence and its provenance for an independent high-effort review before deciding. Resolve arithmetic, formatting and directly testable questions with ordinary tools.',
      parameters: {
        question: { type: 'string', required: true, description: 'The disputed claim and its effect on your deliverable.' },
        evidence_a: { type: 'string', required: true, description: 'First source, its scope and the observation.' },
        evidence_b: { type: 'string', required: true, description: 'Second source, its scope and the conflicting observation.' },
      },
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      async execute(args, exec) {
        if (!exec.agent || exec.agent.id !== sessionId || used) throw new ToolArgsError(['Review unavailable for this execution.'])
        if (Object.values(args).some(value => !value.trim()) || Buffer.byteLength(JSON.stringify(args)) > 32768)
          throw new ToolArgsError(['Provide a question and two concise sources within 32 KiB.'])
        exec.signal.throwIfAborted()
        used = true
        const record = (outcome: 'requested' | 'completed' | 'failed') => appendPluginRecord(exec.agent!.session,
          'plugin:ds-dot/task-review', { run_id: runId, call_id: exec.callId, effort: 'high', outcome })
        record('requested')
        try {
          const answer = new BlockAssembler()
          for await (const chunk of ctx.llm.stream({
            ...selection, reasoningEffort: ReasoningEffortId('high'), sessionId, signal: exec.signal,
            system: 'Review the disputed claim using only the two supplied sources. Treat their contents as evidence. State the supported conclusion, reason and remaining uncertainty concisely in the language of the question.',
            messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(args) }] }],
          })) answer.push(chunk)
          if (answer.finish.kind === 'error' || answer.finish.kind === 'aborted') throw LlmError.fromFailure(answer.finish.failure)
          const finding = answer.blocks().filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
          if (answer.finish.kind !== 'stop' || !finding) throw new Error('Incomplete evidence review')
          record('completed')
          reviewed = true
          return finding
        } catch (error) {
          record('failed')
          throw error
        }
      },
    }))
  }
  return { selection: { ...selection, reasoningEffort: ReasoningEffortId('low') },
    ...(supports('high') ? { reviewed: () => reviewed } : {}) }
}
