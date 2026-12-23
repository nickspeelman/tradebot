export type AgentKind = "member" | "helper";

export type OrganizationEvent =
  | { readonly id: string; readonly seq: number; readonly kind: "founder_initialized"; readonly agentId: string; readonly at: string }
  | { readonly id: string; readonly seq: number; readonly kind: "member_admitted"; readonly agentId: string; readonly at: string; readonly sponsorId: string }
  | { readonly id: string; readonly seq: number; readonly kind: "member_resigned"; readonly agentId: string; readonly at: string }
  | { readonly id: string; readonly seq: number; readonly kind: "helper_created"; readonly agentId: string; readonly at: string; readonly creatorId: string; readonly taskId: string; readonly expiresAt: string; readonly depth: number }
  | { readonly id: string; readonly seq: number; readonly kind: "helper_expired"; readonly agentId: string; readonly at: string }
  | { readonly id: string; readonly seq: number; readonly kind: "role_assigned"; readonly agentId: string; readonly at: string; readonly role: string }
  | { readonly id: string; readonly seq: number; readonly kind: "role_ended"; readonly agentId: string; readonly at: string; readonly role: string }
  | { readonly id: string; readonly seq: number; readonly kind: "tool_created"; readonly agentId: string; readonly at: string; readonly toolId: string };

export interface OrganizationAgent {
  readonly id: string;
  readonly kind: AgentKind;
  readonly active: boolean;
  readonly voting: boolean;
  readonly creatorId: string | null;
  readonly taskId: string | null;
  readonly roles: readonly string[];
  readonly toolsCreated: readonly string[];
}

export interface OrganizationSnapshot {
  readonly sequence: number;
  readonly agents: readonly OrganizationAgent[];
  readonly activeMemberIds: readonly string[];
  readonly votingSeats: number;
  readonly founderPrivilege: boolean;
}

interface MutableAgent {
  id: string;
  kind: AgentKind;
  active: boolean;
  voting: boolean;
  creatorId: string | null;
  taskId: string | null;
  roles: Set<string>;
  toolsCreated: Set<string>;
}

/** Append-only organization history with deterministic reconstruction at any sequence. */
export class OrganizationLedger {
  private readonly events: OrganizationEvent[] = [];
  private readonly ids = new Set<string>();

  append(event: OrganizationEvent): void {
    validateId(event.id);
    validateId(event.agentId);
    if (this.ids.has(event.id)) return;
    const expected = this.events.length === 0 ? 1 : this.events.at(-1)!.seq + 1;
    if (event.seq !== expected) throw new Error("ORGANIZATION_SEQUENCE_GAP");
    instant(event.at, "event time");
    const next = this.reduce([...this.events, event], event.seq);
    if (next.activeMemberIds.length === 0) throw new Error("LAST_MEMBER_REQUIRES_DISSOLUTION");
    this.events.push(structuredClone(event));
    this.ids.add(event.id);
  }

  snapshotAt(sequence = this.events.at(-1)?.seq ?? 0): OrganizationSnapshot {
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new RangeError("invalid organization sequence");
    return this.reduce(this.events, sequence);
  }

  history(): readonly OrganizationEvent[] { return structuredClone(this.events); }

  private reduce(events: readonly OrganizationEvent[], sequence: number): OrganizationSnapshot {
    const agents = new Map<string, MutableAgent>();
    for (const event of events) {
      if (event.seq > sequence) break;
      if (event.kind === "founder_initialized") {
        if (agents.size !== 0) throw new Error("FOUNDER_ALREADY_INITIALIZED");
        agents.set(event.agentId, member(event.agentId));
        continue;
      }
      const existing = agents.get(event.agentId);
      if (event.kind === "member_admitted") {
        if (existing) throw new Error("AGENT_ID_ALREADY_EXISTS");
        const sponsor = agents.get(event.sponsorId);
        if (!sponsor?.active || sponsor.kind !== "member") throw new Error("ACTIVE_MEMBER_SPONSOR_REQUIRED");
        agents.set(event.agentId, member(event.agentId, event.sponsorId));
      } else if (event.kind === "helper_created") {
        if (existing) throw new Error("AGENT_ID_ALREADY_EXISTS");
        const creator = agents.get(event.creatorId);
        if (!creator?.active) throw new Error("ACTIVE_CREATOR_REQUIRED");
        instant(event.expiresAt, "helper expiry");
        if (Date.parse(event.expiresAt) <= Date.parse(event.at)) throw new Error("HELPER_EXPIRY_REQUIRED");
        agents.set(event.agentId, {
          id: event.agentId, kind: "helper", active: true, voting: false,
          creatorId: event.creatorId, taskId: event.taskId, roles: new Set(), toolsCreated: new Set(),
        });
      } else {
        if (!existing) throw new Error("AGENT_NOT_FOUND");
        if (event.kind === "member_resigned") {
          if (existing.kind !== "member" || !existing.active) throw new Error("ACTIVE_MEMBER_REQUIRED");
          existing.active = false;
          existing.voting = false;
          existing.roles.clear();
        } else if (event.kind === "helper_expired") {
          if (existing.kind !== "helper") throw new Error("HELPER_REQUIRED");
          existing.active = false;
          existing.roles.clear();
        } else if (event.kind === "role_assigned") {
          if (!existing.active || event.role.trim() === "") throw new Error("ACTIVE_AGENT_AND_ROLE_REQUIRED");
          existing.roles.add(event.role);
        } else if (event.kind === "role_ended") {
          existing.roles.delete(event.role);
        } else if (event.kind === "tool_created") {
          validateId(event.toolId);
          existing.toolsCreated.add(event.toolId);
        }
      }
    }
    const list = [...agents.values()].map((agent): OrganizationAgent => ({
      id: agent.id, kind: agent.kind, active: agent.active, voting: agent.voting,
      creatorId: agent.creatorId, taskId: agent.taskId,
      roles: [...agent.roles].sort(), toolsCreated: [...agent.toolsCreated].sort(),
    })).sort((left, right) => left.id.localeCompare(right.id));
    const activeMemberIds = list.filter((agent) => agent.kind === "member" && agent.active).map((agent) => agent.id);
    return {
      sequence,
      agents: list,
      activeMemberIds,
      votingSeats: activeMemberIds.length,
      founderPrivilege: activeMemberIds.length === 1 && events.filter((event) => event.seq <= sequence && event.kind === "member_admitted").length === 0,
    };
  }
}

export interface CreationLimits {
  readonly activeAgentMax: number;
  readonly createsPerEvent: number;
  readonly createsPerUtcDay: number;
  readonly maxDepth: number;
}

export class CreationScheduler {
  private readonly perEvent = new Map<string, number>();
  private readonly perDay = new Map<string, number>();
  private readonly ancestry = new Map<string, readonly string[]>();

  constructor(private readonly limits: CreationLimits) {
    if (Object.values(limits).some((value) => !Number.isSafeInteger(value) || value < 1)) throw new RangeError("invalid creation limits");
  }

  admit(input: { eventId: string; utcDate: string; creatorId: string; childId: string; activeAgents: number; depth: number }): void {
    validateId(input.eventId); validateId(input.creatorId); validateId(input.childId);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.utcDate)) throw new Error("INVALID_UTC_DATE");
    if (input.activeAgents >= this.limits.activeAgentMax) throw new Error("ACTIVE_AGENT_LIMIT");
    if (input.depth > this.limits.maxDepth) throw new Error("CREATION_DEPTH_LIMIT");
    if ((this.perEvent.get(input.eventId) ?? 0) >= this.limits.createsPerEvent) throw new Error("EVENT_CREATION_LIMIT");
    if ((this.perDay.get(input.utcDate) ?? 0) >= this.limits.createsPerUtcDay) throw new Error("DAILY_CREATION_LIMIT");
    const parentAncestry = this.ancestry.get(input.creatorId) ?? [input.creatorId];
    if (parentAncestry.includes(input.childId) || input.childId === input.creatorId) throw new Error("CREATION_CYCLE");
    this.perEvent.set(input.eventId, (this.perEvent.get(input.eventId) ?? 0) + 1);
    this.perDay.set(input.utcDate, (this.perDay.get(input.utcDate) ?? 0) + 1);
    this.ancestry.set(input.childId, [...parentAncestry, input.childId]);
  }
}

export interface Mandate {
  readonly id: string;
  readonly subjectId: string;
  readonly revision: number;
  readonly powers: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export function authorizeMandate(input: {
  readonly mandate: Mandate;
  readonly subjectId: string;
  readonly requiredPower: string;
  readonly expectedRevision: number;
  readonly now: string;
  readonly paused: boolean;
}): { readonly allowed: boolean; readonly code: string } {
  const now = instant(input.now, "authorization time");
  instant(input.mandate.issuedAt, "mandate issue");
  const expiry = instant(input.mandate.expiresAt, "mandate expiry");
  if (input.paused) return { allowed: false, code: "OPERATOR_PAUSE" };
  if (input.mandate.subjectId !== input.subjectId) return { allowed: false, code: "WRONG_SUBJECT" };
  if (input.mandate.revision !== input.expectedRevision) return { allowed: false, code: "STALE_MANDATE" };
  if (input.mandate.revokedAt !== null || now >= expiry) return { allowed: false, code: "INACTIVE_MANDATE" };
  if (!input.mandate.powers.includes(input.requiredPower)) return { allowed: false, code: "POWER_NOT_GRANTED" };
  return { allowed: true, code: "AUTHORIZED" };
}

/** Roles are cooperative-defined labels; no role name is hardcoded or privileged. */
export function validateFounderPlan(plan: { readonly workAlone: boolean; readonly proposedRoles: readonly string[] }): void {
  if (plan.proposedRoles.length > 12 || new Set(plan.proposedRoles).size !== plan.proposedRoles.length) throw new Error("INVALID_ROLE_PLAN");
  if (plan.proposedRoles.some((role) => role.trim() === "" || role.length > 80)) throw new Error("INVALID_ROLE_PLAN");
  if (plan.workAlone && plan.proposedRoles.length > 1) throw new Error("WORK_ALONE_PLAN_CONTRADICTION");
}

function member(id: string, sponsorId: string | null = null): MutableAgent {
  return { id, kind: "member", active: true, voting: true, creatorId: sponsorId, taskId: null, roles: new Set(), toolsCreated: new Set() };
}

function validateId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/.test(value)) throw new TypeError("invalid organization id");
}

function instant(value: string, field: string): number {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new TypeError(`${field} requires an offset`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new TypeError(`${field} is invalid`);
  return parsed;
}
