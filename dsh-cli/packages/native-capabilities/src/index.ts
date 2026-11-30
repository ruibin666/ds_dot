import type {} from '@deepseek-ai/dsh-tools'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { TenantExecutionPolicy } from '../../../../core/lib/index.js'
declare module '@deepseek-ai/cordis' {
  interface Context {
    productTools: ProductTools
    tenantPolicy: TenantExecutionPolicy
  }
}
/** Product admission list; native DSH registration and tenant policy still apply. */
export default class ProductTools extends Service {
  readonly foreground = new Set<string>()
  readonly mutating = new Set<string>()
  constructor(ctx: Context) { super(ctx, 'productTools') }
}
export function exposeTools(ctx: Context, names: readonly string[], mutating: readonly string[] = []) {
  names = names.filter(name => ctx.tools.get(name) !== undefined)
  ctx.effect(() => {
    for (const name of names) {
      ctx.productTools.foreground.add(name)
      if (mutating.includes(name)) ctx.productTools.mutating.add(name)
    }
    return () => { for (const name of names) { ctx.productTools.foreground.delete(name); ctx.productTools.mutating.delete(name) } }
  })
}
