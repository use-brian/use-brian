import type { SessionEvent } from '../session-event-port.js'

type Presentation = { target: 'http'; event: string; data: unknown } | { target: 'bus'; value: SessionEvent }
type Frame = { serialized: string; acknowledge?: () => void }

/** Ordered physical UI disclosures for a native reply. The producer applies
 * backpressure between events (including worker events). Only one incoming
 * event per active producer can cross the batch budget. [COMP:api/chat-route] */
export class NativeReplyPresentation {
  private frames: Frame[] = []
  private bytes = 0
  private pending?: Promise<void>
  private failure?: { error: unknown }
  private timer?: ReturnType<typeof setTimeout>
  private authorize?: () => Promise<void>
  private closed = false

  constructor(private readonly send: (frame: Presentation) => boolean) {}

  start(authorize: () => Promise<void>): void {
    this.authorize = authorize
  }

  stage(frame: Presentation, acknowledge?: () => void): void {
    if (this.closed) return
    if (this.failure) throw this.failure.error
    const serialized = JSON.stringify(frame)
    this.frames.push({ serialized, acknowledge })
    this.bytes += Buffer.byteLength(serialized)
    if (!this.timer && this.authorize) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        // The next producer boundary or publication propagates any failure.
        void this.releaseCurrent().catch(() => {})
      }, 150)
      this.timer.unref()
    }
  }

  async releaseIfFull(): Promise<void> {
    if (this.pending) await this.pending
    if (this.failure) throw this.failure.error
    if (this.bytes >= 128 * 1024 || this.frames.length >= 256) await this.releaseCurrent()
  }

  /** Finish preceding frames before admitting an interactive control. */
  async releaseCurrent(control = false): Promise<void> {
    while (this.pending) await this.pending
    if (this.failure) throw this.failure.error
    if (this.closed || !this.authorize || !this.frames.length && !control) return
    this.cancelTimer()
    const frames = this.take()
    this.pending = this.authorize().then(() => this.sendFrames(frames)).catch(error => {
      this.failure = { error }
      throw error
    }).finally(() => { this.pending = undefined })
    await this.pending
  }

  /** The authenticated writer owns the remaining frames during its transaction. */
  async beforePublication(): Promise<void> {
    this.authorize = undefined
    this.cancelTimer()
    if (this.pending) await this.pending
    if (this.failure) throw this.failure.error
  }

  releasePublished(): void { this.sendFrames(this.take()) }

  /** Stop retains only the prefix the client already received. A refused
   * concurrent batch cannot grant or block the writer's separate decision. */
  async discardStopped(): Promise<void> {
    this.dispose()
    await this.pending?.catch(() => {})
  }

  dispose(): void {
    this.closed = true
    this.cancelTimer()
    this.take()
  }

  private cancelTimer(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private take(): Frame[] {
    const frames = this.frames
    this.frames = []
    this.bytes = 0
    return frames
  }

  private sendFrames(frames: readonly Frame[]): void {
    if (this.closed) return
    let text = ''
    const acknowledgements: Array<() => void> = []
    const flushText = () => {
      if (text && this.send({ target: 'http', event: 'text_delta', data: { text } })) {
        for (const acknowledge of acknowledgements) acknowledge()
      }
      acknowledgements.length = 0
      text = ''
    }
    for (const frame of frames) {
      const value: Presentation = JSON.parse(frame.serialized)
      if (value.target === 'http' && value.event === 'text_delta' && typeof (value.data as {text?:unknown})?.text === 'string') {
        text += (value.data as { text: string }).text
        if (frame.acknowledge) acknowledgements.push(frame.acknowledge)
      } else {
        if (value.target === 'http') flushText()
        this.send(value)
      }
    }
    flushText()
  }
}
