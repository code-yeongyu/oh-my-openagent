type PauseIntent = {
  readonly epoch: number
  readonly acknowledged: PromiseWithResolvers<void>
}

export class PendingPauses {
  readonly #pending = new Map<string, PauseIntent>()

  begin(taskId: string, epoch: number): void {
    const prior = this.#pending.get(taskId)
    if (prior?.epoch === epoch) return
    const intent = {
      epoch,
      acknowledged: Promise.withResolvers<void>(),
    }
    this.#pending.set(taskId, intent)
  }

  settlement(taskId: string, epoch: number): Promise<void> | undefined {
    const intent = this.#pending.get(taskId)
    return intent?.epoch === epoch ? intent.acknowledged.promise : undefined
  }

  acknowledge(taskId: string, epoch: number): void {
    const intent = this.#pending.get(taskId)
    if (intent?.epoch === epoch) intent.acknowledged.resolve()
  }

  clear(taskId: string): void {
    const intent = this.#pending.get(taskId)
    this.#pending.delete(taskId)
    intent?.acknowledged.resolve()
  }
}
