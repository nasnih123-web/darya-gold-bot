/**
 * Small settings/state store over chrome.storage.local (spec §3). Values are versioned so an
 * extension update never silently drops user settings. No credentials are ever stored here.
 */
export interface KeyValueBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export const STORAGE_SCHEMA_VERSION = 1;

export const KEYS = {
  calibration: "dg.calibration.v1",
  botState: "dg.botState.v1",
  ounceFetch: "dg.ounceFetch.v1",
  lastMazaneh: "dg.lastMazaneh.v1",
  controls: "dg.controls.v1",
  tradeClose: "dg.tradeClose.v1",
} as const;

export class ChromeStorageBackend implements KeyValueBackend {
  async get(key: string): Promise<unknown> {
    const r = await chrome.storage.local.get(key);
    return r[key];
  }
  async set(key: string, value: unknown): Promise<void> {
    await chrome.storage.local.set({ [key]: value });
  }
}

/** In-memory backend; a "restart" is simulated by creating a new consumer over the same instance. */
export class MemoryBackend implements KeyValueBackend {
  readonly data = new Map<string, string>();
  failWrites = false;
  async get(key: string): Promise<unknown> {
    const v = this.data.get(key);
    return v === undefined ? undefined : (JSON.parse(v) as unknown);
  }
  async set(key: string, value: unknown): Promise<void> {
    if (this.failWrites) throw new Error("storage write failed");
    this.data.set(key, JSON.stringify(value));
  }
}

interface Envelope<T> {
  readonly v: number;
  readonly savedAtUtcMs: number;
  readonly data: T;
}

export class TypedStore {
  constructor(
    private readonly backend: KeyValueBackend,
    private readonly now: () => number = Date.now,
  ) {}

  async read<T>(key: string, validate: (x: unknown) => x is T): Promise<T | null> {
    const raw = await this.backend.get(key);
    if (typeof raw !== "object" || raw === null) return null;
    const env = raw as Partial<Envelope<unknown>>;
    if (typeof env.v !== "number" || env.v > STORAGE_SCHEMA_VERSION) return null;
    return validate(env.data) ? env.data : null;
  }

  async write<T>(key: string, data: T): Promise<void> {
    const env: Envelope<T> = { v: STORAGE_SCHEMA_VERSION, savedAtUtcMs: this.now(), data };
    await this.backend.set(key, env);
  }
}
