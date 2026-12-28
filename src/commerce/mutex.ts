/**
 * Keyed async mutex: serializes critical sections per key within one
 * process/instance. Cross-instance safety additionally needs the
 * store's atomic primitives (putRecordIfAbsent/compareAndSwapRecord);
 * the mutex makes the reference in-memory deployment race-free and
 * narrows durable-store races to the CAS claim.
 */
export class KeyedMutex {
  private tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => gate);
    this.tails.set(key, tail);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
