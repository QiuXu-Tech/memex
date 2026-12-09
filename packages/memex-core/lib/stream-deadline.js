/** Consume a provider stream with a bounded wait, even if it ignores abort. */
export async function consumeModelStream(llm, options, onChunk, { timeoutMs = 30000, signal, onDispatch } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError('model stream deadline must be positive')
  if (signal?.aborted) throw signal.reason ?? new DOMException('cancelled', 'AbortError')
  const controller = new AbortController()
  let interrupt
  const interrupted = new Promise((_, reject) => { interrupt = reason => { controller.abort(reason); reject(reason) } })
  const cancel = () => interrupt(signal.reason ?? new DOMException('cancelled', 'AbortError'))
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => interrupt(new DOMException('model stream deadline exceeded', 'TimeoutError')), timeoutMs)
  const operation = (async () => {
    if (controller.signal.aborted) throw controller.signal.reason
    onDispatch?.()
    for await (const chunk of llm.stream({ ...options, signal: controller.signal })) {
      if (controller.signal.aborted) throw controller.signal.reason
      onChunk(chunk)
    }
  })()
  try { await Promise.race([operation, interrupted]) } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

/**
 * Collect the visible text of a streamed model response.
 *
 * Deltas may arrive without block boundaries; a closing `block-end` wins over
 * accumulated deltas for the same index, mirroring the harness assembler.
 */
export class TextAccumulator {
  constructor() {
    this.parts = new Map()
  }

  push(chunk) {
    if (chunk?.type === 'text-delta' && Number.isSafeInteger(chunk.index)) {
      if (!this.parts.has(chunk.index)) this.parts.set(chunk.index, chunk.text)
      else this.parts.set(chunk.index, this.parts.get(chunk.index) + chunk.text)
      return
    }
    if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && Number.isSafeInteger(chunk.index)) {
      this.parts.set(chunk.index, chunk.block.text)
    }
  }

  text() {
    return [...this.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text).join('')
  }
}
