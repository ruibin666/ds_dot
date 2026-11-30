// Queue readiness is independent of model availability. Never record payloads or credentials.
export class QueueHealth {
  failures = 0
  consecutiveFailures = 0
  lastSuccessAt: number | null = null
  private lastLoggedAt: number | null = null

  scan(tick: () => void, now = Date.now(), log: (event: object) => void = event => console.error(JSON.stringify(event))) {
    try {
      tick()
      this.lastSuccessAt = now
      if (this.consecutiveFailures) log({ event: 'gateway.queue_recovered', failures: this.consecutiveFailures })
      this.consecutiveFailures = 0
    } catch {
      this.failures++
      this.consecutiveFailures++
      if (this.lastLoggedAt === null || now - this.lastLoggedAt >= 60_000) {
        log({ event: 'gateway.queue_unavailable', failures: this.failures })
        this.lastLoggedAt = now
      }
    }
  }

  snapshot(now = Date.now()) {
    return {
      ready: this.lastSuccessAt !== null && now - this.lastSuccessAt < 10_000 && this.consecutiveFailures === 0,
      last_success_at: this.lastSuccessAt,
      failures: this.failures,
      consecutive_failures: this.consecutiveFailures,
    }
  }
}
