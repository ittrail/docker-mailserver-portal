/**
 * Strictly one job at a time, first come first served (changes run one
 * after the other). A failing job never blocks the ones behind it.
 */
export class WriteQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;

  run<R>(job: () => Promise<R> | R): Promise<R> {
    this.pending++;
    const result = this.tail.then(() => job());
    this.tail = result.then(
      () => { this.pending--; },
      () => { this.pending--; },
    );
    return result;
  }

  /** True when nothing is queued or running. */
  get idle(): boolean {
    return this.pending === 0;
  }

  /** Resolves once everything queued so far has finished. */
  async drain(): Promise<void> {
    await this.tail;
  }
}
