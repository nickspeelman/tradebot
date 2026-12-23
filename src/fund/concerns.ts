import { sha256Hex } from "../shared/sha256";
import type { EthicalConflict } from "./ethics";

export interface Concern {
  readonly id: string;
  readonly rootId: string;
  readonly raisedBy: string;
  readonly statement: string;
  readonly conflict: EthicalConflict;
  readonly raisedAt: string;
  readonly protectedFromRetaliation: true;
}

export interface ConcernResponse {
  readonly concernId: string;
  readonly actor: string;
  readonly kind: "institutional_policy" | "individual_statement" | "guardrail" | "remedy" | "outcome";
  readonly statement: string;
  readonly at: string;
  readonly evidenceIds: readonly string[];
}

export class ConcernRegistry {
  private readonly concerns = new Map<string, Concern>();
  private readonly dedupe = new Map<string, string>();
  private readonly responses = new Map<string, ConcernResponse[]>();

  raise(concern: Concern): { readonly recorded: boolean; readonly concernId: string } {
    validateId(concern.id); validateId(concern.rootId); validateId(concern.raisedBy);
    if (!concern.statement.trim()) throw new Error("CONCERN_STATEMENT_REQUIRED");
    instant(concern.raisedAt);
    const key = `${concern.rootId}:${sha256Hex(concern.statement.trim().toLowerCase())}`;
    const duplicate = this.dedupe.get(key);
    if (duplicate) return { recorded: false, concernId: duplicate };
    this.concerns.set(concern.id, structuredClone(concern));
    this.dedupe.set(key, concern.id);
    return { recorded: true, concernId: concern.id };
  }

  respond(response: ConcernResponse): void {
    validateId(response.concernId); validateId(response.actor); instant(response.at);
    if (!this.concerns.has(response.concernId)) throw new Error("CONCERN_NOT_FOUND");
    if (!response.statement.trim()) throw new Error("RESPONSE_STATEMENT_REQUIRED");
    const list = this.responses.get(response.concernId) ?? [];
    list.push(structuredClone(response));
    this.responses.set(response.concernId, list);
  }

  trace(concernId: string): { readonly concern: Concern; readonly individualStatements: readonly ConcernResponse[]; readonly policies: readonly ConcernResponse[]; readonly guardrails: readonly ConcernResponse[]; readonly remedies: readonly ConcernResponse[]; readonly outcomes: readonly ConcernResponse[] } {
    const concern = this.concerns.get(concernId);
    if (!concern) throw new Error("CONCERN_NOT_FOUND");
    const responses = this.responses.get(concernId) ?? [];
    const pick = (kind: ConcernResponse["kind"]) => responses.filter((item) => item.kind === kind);
    return {
      concern: structuredClone(concern),
      individualStatements: structuredClone(pick("individual_statement")),
      policies: structuredClone(pick("institutional_policy")),
      guardrails: structuredClone(pick("guardrail")),
      remedies: structuredClone(pick("remedy")),
      outcomes: structuredClone(pick("outcome")),
    };
  }
}

function validateId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value)) throw new TypeError("invalid concern id");
}

function instant(value: string): void {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) throw new TypeError("invalid concern instant");
}
