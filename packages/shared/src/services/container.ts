type Cleanup = () => void | Promise<void>;
type Provider<S, T> = (
  services: Readonly<S>,
  onClose: (cleanup: Cleanup, phase?: "drain") => void,
) => T;
export type Registrations<S> = { [K in keyof S]-?: Provider<S, S[K]> };

/** One application lifetime. Only registration functions see the service lookup. */
export class ServiceContainer<S extends object> {
  private readonly providers: Registrations<S>;
  private readonly services: Readonly<S>;
  private readonly values = new Map<keyof S, S[keyof S]>();
  private readonly building = new Set<keyof S>();
  private readonly running = new Set<Promise<unknown>>();
  private readonly drain: Cleanup[] = [];
  private readonly cleanup: Cleanup[] = [];
  private started = false;
  private closed = false;
  private closing?: Promise<void>;

  constructor(providers: Registrations<S>) {
    this.providers = { ...providers };
    const services = Object.create(null);
    for (const key of Object.keys(providers) as (keyof S)[]) {
      Object.defineProperty(services, key, { enumerable: true, get: () => this.build(key) });
    }
    this.services = Object.freeze(services);
  }

  /** Values, including functions, belong to the caller and only to this instance. */
  register<K extends keyof S>(key: K, value: S[K]): this {
    this.checkRegistration(key);
    this.values.set(key, value);
    return this;
  }

  registerFactory<K extends keyof S>(key: K, factory: Provider<S, S[K]>): this {
    this.checkRegistration(key);
    this.values.delete(key);
    this.providers[key] = factory;
    return this;
  }

  private checkRegistration(key: keyof S) {
    if (this.started || this.closing)
      throw new Error("Registrations are sealed. Fork before replacing " + String(key));
    if (!Object.hasOwn(this.providers, key)) throw new Error("Unknown service: " + String(key));
  }

  /** Copy construction rules only. No resolved values, borrowed objects or cleanup tasks. */
  fork(): ServiceContainer<S> {
    return new ServiceContainer(this.providers);
  }

  resolve<K extends keyof S>(key: K): S[K] {
    if (this.closing) throw new Error("Container closed");
    this.started = true;
    return this.build(key);
  }

  /** Give a direct operation a lifetime when it may race with shutdown. */
  async run<T>(operation: (services: Readonly<S>) => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Container closed");
    this.started = true;
    const pending = Promise.resolve().then(() => operation(this.services));
    this.running.add(pending);
    try {
      return await pending;
    } finally {
      this.running.delete(pending);
    }
  }

  private build<K extends keyof S>(key: K): S[K] {
    if (this.closed) throw new Error("Container closed");
    if (this.values.has(key)) return this.values.get(key) as S[K];
    if (!Object.hasOwn(this.providers, key)) throw new Error("Unknown service: " + String(key));
    if (this.building.has(key))
      throw new Error("Circular dependency: " + [...this.building, key].map(String).join(" -> "));
    this.building.add(key);
    try {
      const value = this.providers[key](this.services, (fn, phase) =>
        (phase === "drain" ? this.drain : this.cleanup).push(fn),
      );
      this.values.set(key, value);
      return value;
    } finally {
      this.building.delete(key);
    }
  }

  close(): Promise<void> {
    return (this.closing ??= this.shutdown());
  }

  private async shutdown() {
    const errors: unknown[] = [];
    const release = async (fn: Cleanup) => {
      try {
        await fn();
      } catch (error) {
        errors.push(error);
      }
    };
    // Stop admission on all open transports synchronously, before waiting on any work.
    // Accepted operations can still resolve dependencies until both entry points drain.
    const drains = this.drain.splice(0).map(release);
    await Promise.allSettled([...drains, ...this.running]);
    while (this.drain.length) await release(this.drain.pop()!);
    this.closed = true;
    while (this.cleanup.length) await release(this.cleanup.pop()!);
    this.values.clear();
    if (errors.length) throw new AggregateError(errors, "Closing application services failed");
  }
}
