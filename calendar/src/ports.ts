export interface ScheduleTimers {
  create(input: unknown, now?: number): { id: string; due_at: string }
  get(id: string): { time_zone: string }
  fireIfDue(id:string,now:number):number
  cancel(id: string): void
}

export interface CalendarClock {
  localInstant(value: unknown): { at: string }
  offsetInstant(value: unknown): number
}

export type ReadReceipt = (run: string) => object | null

export function scheduleClock(due:string, fired:number, zone:string, publishedAt?:string) {
  const local=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,dateStyle:'short',timeStyle:'medium',hourCycle:'h23'})
  return {time_zone:zone,scheduled_local:local.format(new Date(due)),triggered_local:local.format(new Date(fired)),
    ...(publishedAt ? {published_local:local.format(new Date(publishedAt))} : {})}
}
