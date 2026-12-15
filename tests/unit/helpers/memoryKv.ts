import type { z } from 'zod'
import type { KeyValue, Vault } from '../../../src/main/web/store'

/** In-memory stand-ins for the settings table and the encrypted vault. */
export class MemoryKv implements KeyValue {
  readonly data = new Map<string, unknown>()
  getValue<T extends z.ZodTypeAny>(key: string, schema: T): z.output<T> {
    const parsed = schema.safeParse(structuredClone(this.data.get(key)))
    if (parsed.success) return parsed.data
    const empty = schema.safeParse({})
    return empty.success ? empty.data : schema.parse(undefined)
  }
  setValue(key: string, value: unknown): void {
    this.data.set(key, structuredClone(value))
  }
}

export class MemoryVault implements Vault {
  readonly data = new Map<string, string>()
  get(name: string): string | null {
    return this.data.get(name) ?? null
  }
  set(name: string, value: string): void {
    this.data.set(name, value)
  }
  delete(name: string): void {
    this.data.delete(name)
  }
}
