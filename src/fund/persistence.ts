import { sha256Hex } from "../shared/sha256";

export type JsonValue = null | boolean | number | string | JsonValue[] | { readonly [key: string]: JsonValue };

export interface StateEnvelope<T extends JsonValue> {
  readonly schemaVersion: number;
  readonly exportedAt: string;
  readonly namespace: string;
  readonly payload: T;
  readonly digest: `sha256:${string}`;
}

export function createStateEnvelope<T extends JsonValue>(schemaVersion: number, exportedAt: string, namespace: string, payload: T): StateEnvelope<T> {
  if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) throw new RangeError("invalid schema version");
  if (!namespace.trim()) throw new Error("namespace is required");
  if (!Number.isFinite(Date.parse(exportedAt))) throw new Error("invalid export time");
  const material = canonicalJson({ schemaVersion, exportedAt, namespace, payload });
  return { schemaVersion, exportedAt, namespace, payload: structuredClone(payload), digest: `sha256:${sha256Hex(material)}` };
}

export function verifyStateEnvelope<T extends JsonValue>(envelope: StateEnvelope<T>): void {
  const expected = createStateEnvelope(envelope.schemaVersion, envelope.exportedAt, envelope.namespace, envelope.payload).digest;
  if (expected !== envelope.digest) throw new Error("BACKUP_DIGEST_MISMATCH");
}

export type Migration = (value: JsonValue) => JsonValue;

export class MigrationPlan {
  private readonly steps = new Map<number, Migration>();
  constructor(readonly currentVersion: number) {}

  add(fromVersion: number, migration: Migration): this {
    if (fromVersion < 1 || fromVersion >= this.currentVersion || this.steps.has(fromVersion)) throw new Error("INVALID_MIGRATION_STEP");
    this.steps.set(fromVersion, migration);
    return this;
  }

  migrate<T extends JsonValue>(source: StateEnvelope<T>, onStep?: (from: number, to: number) => void): StateEnvelope<JsonValue> {
    verifyStateEnvelope(source);
    if (source.schemaVersion > this.currentVersion) throw new Error("BACKUP_SCHEMA_TOO_NEW");
    let version = source.schemaVersion;
    let payload: JsonValue = structuredClone(source.payload);
    while (version < this.currentVersion) {
      const migration = this.steps.get(version);
      if (!migration) throw new Error(`MISSING_MIGRATION_${version}`);
      // Work on a clone so interruption never mutates the verified source.
      const candidate = migration(structuredClone(payload));
      onStep?.(version, version + 1);
      payload = structuredClone(candidate);
      version += 1;
    }
    return createStateEnvelope(version, source.exportedAt, source.namespace, payload);
  }
}

export function restoreForComparison<T extends JsonValue>(envelope: StateEnvelope<T>, targetNamespace: string): { readonly payload: T; readonly externalEffects: 0 } {
  verifyStateEnvelope(envelope);
  if (!targetNamespace.startsWith("disposable-")) throw new Error("RESTORE_REQUIRES_DISPOSABLE_NAMESPACE");
  if (targetNamespace === envelope.namespace) throw new Error("RESTORE_CANNOT_OVERWRITE_SOURCE");
  return { payload: structuredClone(envelope.payload), externalEffects: 0 };
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`).join(",")}}`;
}
