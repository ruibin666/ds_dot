import type { ImmediateResponse } from '../immediate-response.ts'
import { HandoffValidationError } from '../tools/helpers.ts'
export const trackingToolNames = new Set(['track_item', 'list_tracked_items', 'update_tracked_item'])
export function executeTrackingTool(tracking: NonNullable<ImmediateResponse['tracking']>, name: string, args: Record<string, any>): unknown {
  if (name === 'track_item') return tracking.create(args)
  if (name === 'list_tracked_items') return tracking.list(typeof args.status === 'string' ? args.status : undefined)
  if (typeof args.id !== 'string' || !args.id.trim()) throw new HandoffValidationError('invalid_tracking_id')
  const updated = tracking.update(args.id.trim(), args)
  if (!updated) throw new HandoffValidationError('unknown_tracking_id')
  return updated
}
