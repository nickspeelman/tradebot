import { Decimal } from "../shared/decimal";

export type ScalarType = "decimal" | "positive_decimal" | "integer" | "boolean" | "string" | "timestamp";
export type ToolType = ScalarType | { readonly list: ToolType } | { readonly record: Readonly<Record<string, ToolType>> };

export type ToolValue = null | boolean | string | Decimal | ToolValue[] | { readonly [key: string]: ToolValue };

export interface ToolTestCase {
  readonly input: Readonly<Record<string, unknown>>;
  readonly expected?: unknown;
  readonly error?: string;
}

export interface ToolProgram {
  readonly name: string;
  readonly toolId: string;
  readonly version: number;
  readonly kind: "pure" | "stateful" | "workflow";
  readonly inputs: Readonly<Record<string, ToolType>>;
  readonly output: ToolType;
  readonly requires: readonly { readonly toolId: string; readonly version: number; readonly digest: string }[];
  readonly precondition?: readonly unknown[];
  readonly body: unknown;
  readonly tests: readonly ToolTestCase[];
  readonly requestedCapabilities: readonly string[];
  readonly maxSteps?: number;
  readonly maxOutputBytes?: number;
}

export interface ToolIntent {
  readonly kind: string;
  readonly payload: ToolValue;
}

export type ToolRunResult = {
  readonly ok: true;
  readonly value: ToolValue;
  readonly intents: readonly ToolIntent[];
  readonly stateUpdates: Readonly<Record<string, ToolValue>>;
  readonly steps: number;
} | {
  readonly ok: false;
  readonly error: string;
  readonly steps: number;
};

export interface InterpreterLimits {
  readonly maxDefinitionBytes: number;
  readonly maxNodes: number;
  readonly maxItems: number;
  readonly maxDepth: number;
  readonly maxSteps: number;
  readonly maxOutputBytes: number;
  readonly maxIntents: number;
}

export const DEFAULT_INTERPRETER_LIMITS: InterpreterLimits = {
  maxDefinitionBytes: 16_384,
  maxNodes: 128,
  maxItems: 256,
  maxDepth: 4,
  maxSteps: 2_000,
  maxOutputBytes: 8_192,
  maxIntents: 4,
};

export type ResolveTool = (toolId: string, version: number) => ToolProgram | undefined;

class ToolRuntimeError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface Runtime {
  readonly limits: InterpreterLimits;
  readonly resolveTool: ResolveTool;
  readonly callStack: readonly string[];
  readonly args: Readonly<Record<string, ToolValue>>;
  readonly variables: Readonly<Record<string, ToolValue>>;
  readonly intents: ToolIntent[];
  readonly dependencies: ReadonlySet<string>;
  readonly timeCeilingMs: number | null;
  readonly state: Readonly<Record<string, ToolValue>>;
  readonly stateUpdates: Record<string, ToolValue>;
  readonly meter: { steps: number };
}

const isRecord = (value: ToolValue): value is { readonly [key: string]: ToolValue } =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Decimal);

const asDecimal = (value: ToolValue): Decimal => {
  if (!(value instanceof Decimal)) throw new ToolRuntimeError("TYPE_DECIMAL");
  return value;
};

const asBoolean = (value: ToolValue): boolean => {
  if (typeof value !== "boolean") throw new ToolRuntimeError("TYPE_BOOLEAN");
  return value;
};

const asList = (value: ToolValue): ToolValue[] => {
  if (!Array.isArray(value)) throw new ToolRuntimeError("TYPE_LIST");
  return value;
};

function charge(runtime: Runtime, amount = 1): void {
  runtime.meter.steps += amount;
  if (runtime.meter.steps > runtime.limits.maxSteps) throw new ToolRuntimeError("STEP_LIMIT");
}

function parseInput(type: ToolType, raw: unknown, limits: InterpreterLimits, timeCeilingMs: number | null): ToolValue {
  if (typeof type === "string") {
    switch (type) {
      case "decimal":
      case "positive_decimal": {
        if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "bigint") {
          throw new ToolRuntimeError("INVALID_INPUT");
        }
        const value = Decimal.parse(raw);
        if (type === "positive_decimal" && !value.gt(Decimal.ZERO)) throw new ToolRuntimeError("INVALID_INPUT");
        return value;
      }
      case "integer":
        if (typeof raw !== "number" || !Number.isSafeInteger(raw)) throw new ToolRuntimeError("INVALID_INPUT");
        return Decimal.fromInteger(raw);
      case "boolean":
        if (typeof raw !== "boolean") throw new ToolRuntimeError("INVALID_INPUT");
        return raw;
      case "string":
        if (typeof raw !== "string" || raw.length > 4_096) throw new ToolRuntimeError("INVALID_INPUT");
        return raw;
      case "timestamp":
        if (typeof raw !== "string" || !Number.isFinite(Date.parse(raw))) throw new ToolRuntimeError("INVALID_INPUT");
        if (timeCeilingMs !== null && Date.parse(raw) > timeCeilingMs) throw new ToolRuntimeError("FUTURE_OBSERVATION");
        return raw;
    }
  }
  if ("list" in type) {
    if (!Array.isArray(raw) || raw.length > limits.maxItems) throw new ToolRuntimeError("INVALID_INPUT");
    return raw.map((item) => parseInput(type.list, item, limits, timeCeilingMs));
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ToolRuntimeError("INVALID_INPUT");
  const source = raw as Record<string, unknown>;
  const allowed = Object.keys(type.record);
  if (Object.keys(source).some((key) => !allowed.includes(key) || key === "__proto__")) {
    throw new ToolRuntimeError("INVALID_INPUT");
  }
  const result: Record<string, ToolValue> = Object.create(null) as Record<string, ToolValue>;
  for (const [key, fieldType] of Object.entries(type.record)) {
    if (!(key in source)) throw new ToolRuntimeError("INVALID_INPUT");
    result[key] = parseInput(fieldType, source[key], limits, timeCeilingMs);
  }
  return result;
}

function serializeValue(value: ToolValue): unknown {
  if (value instanceof Decimal) return value.toString();
  if (Array.isArray(value)) return value.map(serializeValue);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serializeValue(item)]));
  return value;
}

function valuesEqual(left: ToolValue, right: ToolValue): boolean {
  if (left instanceof Decimal && right instanceof Decimal) return left.eq(right);
  return JSON.stringify(serializeValue(left)) === JSON.stringify(serializeValue(right));
}

function evalNode(node: unknown, runtime: Runtime): ToolValue {
  charge(runtime);
  if (node === null || typeof node === "boolean") return node;
  if (typeof node === "number") {
    if (!Number.isSafeInteger(node)) throw new ToolRuntimeError("NONFINITE_OR_IMPRECISE_NUMBER");
    return Decimal.fromInteger(node);
  }
  if (typeof node === "string") {
    // Bare program strings are exact decimal literals. Text uses ["literal", value].
    try { return Decimal.parse(node); } catch { throw new ToolRuntimeError("UNKNOWN_BARE_LITERAL"); }
  }
  if (!Array.isArray(node) || node.length === 0 || typeof node[0] !== "string") {
    throw new ToolRuntimeError("INVALID_NODE");
  }
  const op = node[0];
  const at = (index: number): unknown => {
    if (index >= node.length) throw new ToolRuntimeError("INVALID_NODE");
    return node[index];
  };
  switch (op) {
    case "literal": {
      const value = at(1);
      if (value === null || typeof value === "boolean" || typeof value === "string") return value;
      throw new ToolRuntimeError("INVALID_LITERAL");
    }
    case "arg": {
      const name = at(1);
      if (typeof name !== "string" || runtime.args[name] === undefined) throw new ToolRuntimeError("UNKNOWN_ARGUMENT");
      return runtime.args[name];
    }
    case "var": {
      const name = at(1);
      if (typeof name !== "string" || runtime.variables[name] === undefined) throw new ToolRuntimeError("UNKNOWN_VARIABLE");
      return runtime.variables[name];
    }
    case "add": return asDecimal(evalNode(at(1), runtime)).add(asDecimal(evalNode(at(2), runtime)));
    case "sub": return asDecimal(evalNode(at(1), runtime)).sub(asDecimal(evalNode(at(2), runtime)));
    case "mul": return asDecimal(evalNode(at(1), runtime)).mul(asDecimal(evalNode(at(2), runtime)));
    case "div": {
      try { return asDecimal(evalNode(at(1), runtime)).div(asDecimal(evalNode(at(2), runtime))); }
      catch (error) { if (error instanceof RangeError) throw new ToolRuntimeError("DIVISION_BY_ZERO"); throw error; }
    }
    case "min": {
      const values = node.slice(1).map((item) => asDecimal(evalNode(item, runtime)));
      return Decimal.min(...values);
    }
    case "max": {
      const values = node.slice(1).map((item) => asDecimal(evalNode(item, runtime)));
      return Decimal.max(...values);
    }
    case "gt": return asDecimal(evalNode(at(1), runtime)).gt(asDecimal(evalNode(at(2), runtime)));
    case "gte": return asDecimal(evalNode(at(1), runtime)).gte(asDecimal(evalNode(at(2), runtime)));
    case "lt": return asDecimal(evalNode(at(1), runtime)).lt(asDecimal(evalNode(at(2), runtime)));
    case "lte": return asDecimal(evalNode(at(1), runtime)).lte(asDecimal(evalNode(at(2), runtime)));
    case "eq": return valuesEqual(evalNode(at(1), runtime), evalNode(at(2), runtime));
    case "and": return node.slice(1).every((item) => asBoolean(evalNode(item, runtime)));
    case "or": return node.slice(1).some((item) => asBoolean(evalNode(item, runtime)));
    case "not": return !asBoolean(evalNode(at(1), runtime));
    case "if": return asBoolean(evalNode(at(1), runtime)) ? evalNode(at(2), runtime) : evalNode(at(3), runtime);
    case "list": {
      const result = node.slice(1).map((item) => evalNode(item, runtime));
      if (result.length > runtime.limits.maxItems) throw new ToolRuntimeError("COLLECTION_LIMIT");
      return result;
    }
    case "record": {
      const raw = at(1);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ToolRuntimeError("INVALID_RECORD");
      const entries = Object.entries(raw as Record<string, unknown>);
      if (entries.length > runtime.limits.maxItems) throw new ToolRuntimeError("COLLECTION_LIMIT");
      const result: Record<string, ToolValue> = Object.create(null) as Record<string, ToolValue>;
      for (const [key, expression] of entries) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") throw new ToolRuntimeError("UNSAFE_KEY");
        result[key] = evalNode(expression, runtime);
      }
      return result;
    }
    case "get": {
      const record = evalNode(at(1), runtime);
      const key = at(2);
      if (!isRecord(record) || typeof key !== "string" || record[key] === undefined) throw new ToolRuntimeError("MISSING_FIELD");
      return record[key];
    }
    case "length": return Decimal.fromInteger(asList(evalNode(at(1), runtime)).length);
    case "state_get": {
      const key = at(1);
      if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new ToolRuntimeError("UNSAFE_KEY");
      }
      const value = runtime.stateUpdates[key] ?? runtime.state[key];
      if (value === undefined) return evalNode(at(2), runtime);
      return value;
    }
    case "state_set": {
      const key = at(1);
      if (typeof key !== "string" || key.length === 0 || key.length > 128 || key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new ToolRuntimeError("UNSAFE_KEY");
      }
      const value = evalNode(at(2), runtime);
      runtime.stateUpdates[key] = value;
      return value;
    }
    case "map": {
      const list = asList(evalNode(at(1), runtime));
      const name = at(2);
      if (typeof name !== "string") throw new ToolRuntimeError("INVALID_BINDING");
      return list.map((item) => evalNode(at(3), { ...runtime, variables: { ...runtime.variables, [name]: item } }));
    }
    case "filter": {
      const list = asList(evalNode(at(1), runtime));
      const name = at(2);
      if (typeof name !== "string") throw new ToolRuntimeError("INVALID_BINDING");
      return list.filter((item) => asBoolean(evalNode(at(3), { ...runtime, variables: { ...runtime.variables, [name]: item } })));
    }
    case "reduce": {
      const list = asList(evalNode(at(1), runtime));
      const accumulatorName = at(2);
      const itemName = at(3);
      if (typeof accumulatorName !== "string" || typeof itemName !== "string") throw new ToolRuntimeError("INVALID_BINDING");
      let accumulator = evalNode(at(4), runtime);
      for (const item of list) {
        accumulator = evalNode(at(5), {
          ...runtime,
          variables: { ...runtime.variables, [accumulatorName]: accumulator, [itemName]: item },
        });
      }
      return accumulator;
    }
    case "sort": {
      const list = [...asList(evalNode(at(1), runtime))];
      charge(runtime, Math.ceil(list.length * Math.log2(Math.max(1, list.length))));
      if (!list.every((item) => item instanceof Decimal)) throw new ToolRuntimeError("TYPE_DECIMAL_LIST");
      return list.sort((left, right) => asDecimal(left).compare(asDecimal(right)));
    }
    case "rolling_mean": {
      const list = asList(evalNode(at(1), runtime)).map(asDecimal);
      const windowValue = asDecimal(evalNode(at(2), runtime));
      const window = Number(windowValue.units / Decimal.SCALE);
      if (!Number.isSafeInteger(window) || window <= 0 || window > list.length) throw new ToolRuntimeError("INVALID_WINDOW");
      const output: Decimal[] = [];
      for (let index = window - 1; index < list.length; index += 1) {
        charge(runtime, window);
        let sum = Decimal.ZERO;
        for (let cursor = index - window + 1; cursor <= index; cursor += 1) {
          const value = list[cursor];
          if (value === undefined) throw new ToolRuntimeError("INVALID_WINDOW");
          sum = sum.add(value);
        }
        output.push(sum.divInteger(window));
      }
      return output;
    }
    case "rolling_sum": {
      const list = asList(evalNode(at(1), runtime)).map(asDecimal);
      const windowValue = asDecimal(evalNode(at(2), runtime));
      const window = Number(windowValue.units / Decimal.SCALE);
      if (!Number.isSafeInteger(window) || window <= 0 || window > list.length) throw new ToolRuntimeError("INVALID_WINDOW");
      const output: Decimal[] = [];
      for (let index = window - 1; index < list.length; index += 1) {
        charge(runtime, window);
        let sum = Decimal.ZERO;
        for (let cursor = index - window + 1; cursor <= index; cursor += 1) {
          const value = list[cursor];
          if (value === undefined) throw new ToolRuntimeError("INVALID_WINDOW");
          sum = sum.add(value);
        }
        output.push(sum);
      }
      return output;
    }
    case "rule_table": {
      const rows = at(1);
      if (!Array.isArray(rows) || rows.length > runtime.limits.maxItems) throw new ToolRuntimeError("INVALID_RULE_TABLE");
      for (const row of rows) {
        charge(runtime);
        if (!Array.isArray(row) || row.length !== 2) throw new ToolRuntimeError("INVALID_RULE_TABLE");
        if (asBoolean(evalNode(row[0], runtime))) return evalNode(row[1], runtime);
      }
      return evalNode(at(2), runtime);
    }
    case "time_window_join": {
      const left = asList(evalNode(at(1), runtime));
      const right = asList(evalNode(at(2), runtime));
      const leftTimeKey = at(3);
      const rightTimeKey = at(4);
      const maxDelta = asDecimal(evalNode(at(5), runtime));
      if (typeof leftTimeKey !== "string" || typeof rightTimeKey !== "string") throw new ToolRuntimeError("INVALID_TIME_KEY");
      const maxDeltaMs = Number(maxDelta.units / Decimal.SCALE) * 1_000;
      if (!Number.isSafeInteger(maxDeltaMs) || maxDeltaMs < 0) throw new ToolRuntimeError("INVALID_TIME_WINDOW");
      const joined: ToolValue[] = [];
      for (const leftValue of left) {
        if (!isRecord(leftValue) || typeof leftValue[leftTimeKey] !== "string") throw new ToolRuntimeError("INVALID_TIMESTAMP_RECORD");
        const leftTime = Date.parse(leftValue[leftTimeKey] as string);
        if (!Number.isFinite(leftTime) || (runtime.timeCeilingMs !== null && leftTime > runtime.timeCeilingMs)) {
          throw new ToolRuntimeError("FUTURE_OBSERVATION");
        }
        for (const rightValue of right) {
          charge(runtime);
          if (!isRecord(rightValue) || typeof rightValue[rightTimeKey] !== "string") throw new ToolRuntimeError("INVALID_TIMESTAMP_RECORD");
          const rightTime = Date.parse(rightValue[rightTimeKey] as string);
          if (!Number.isFinite(rightTime) || (runtime.timeCeilingMs !== null && rightTime > runtime.timeCeilingMs)) {
            throw new ToolRuntimeError("FUTURE_OBSERVATION");
          }
          if (Math.abs(leftTime - rightTime) <= maxDeltaMs) joined.push({ left: leftValue, right: rightValue });
          if (joined.length > runtime.limits.maxItems) throw new ToolRuntimeError("COLLECTION_LIMIT");
        }
      }
      return joined;
    }
    case "intent": {
      if (runtime.intents.length >= runtime.limits.maxIntents) throw new ToolRuntimeError("INTENT_LIMIT");
      const kind = at(1);
      if (typeof kind !== "string") throw new ToolRuntimeError("INVALID_INTENT");
      const intent = { kind, payload: evalNode(at(2), runtime) };
      runtime.intents.push(intent);
      return intent.payload;
    }
    case "call": {
      const toolId = at(1);
      const versionNode = at(2);
      if (typeof toolId !== "string" || typeof versionNode !== "number" || !Number.isSafeInteger(versionNode)) {
        throw new ToolRuntimeError("INVALID_CALL");
      }
      const key = `${toolId}@${versionNode}`;
      if (!runtime.dependencies.has(key)) throw new ToolRuntimeError("UNDECLARED_DEPENDENCY");
      if (runtime.callStack.includes(key)) throw new ToolRuntimeError("TOOL_CYCLE");
      if (runtime.callStack.length >= runtime.limits.maxDepth) throw new ToolRuntimeError("CALL_DEPTH");
      const called = runtime.resolveTool(toolId, versionNode);
      if (called === undefined) throw new ToolRuntimeError("MISSING_DEPENDENCY");
      const rawArgs = evalNode(at(3), runtime);
      if (!isRecord(rawArgs)) throw new ToolRuntimeError("INVALID_CALL_ARGUMENTS");
      const nativeArgs = Object.fromEntries(Object.entries(rawArgs).map(([name, value]) => [name, serializeValue(value)]));
      const result = executeTool(called, nativeArgs, runtime.resolveTool, runtime.limits, runtime.meter.steps, [...runtime.callStack, key], runtime.intents,
        runtime.timeCeilingMs === null ? undefined : new Date(runtime.timeCeilingMs).toISOString());
      runtime.meter.steps = result.steps;
      if (!result.ok) throw new ToolRuntimeError(result.error);
      return result.value;
    }
    default:
      throw new ToolRuntimeError("UNKNOWN_OPERATION");
  }
}

function checkOutput(type: ToolType, value: ToolValue): boolean {
  if (typeof type === "string") {
    if (type === "decimal") return value instanceof Decimal;
    if (type === "positive_decimal") return value instanceof Decimal && value.gt(Decimal.ZERO);
    if (type === "integer") return value instanceof Decimal && value.units % Decimal.SCALE === 0n;
    if (type === "boolean") return typeof value === "boolean";
    if (type === "string") return typeof value === "string";
    return typeof value === "string" && Number.isFinite(Date.parse(value));
  }
  if ("list" in type) return Array.isArray(value) && value.every((item) => checkOutput(type.list, item));
  if (!isRecord(value)) return false;
  return Object.entries(type.record).every(([key, field]) => value[key] !== undefined && checkOutput(field, value[key]));
}

export function executeTool(
  program: ToolProgram,
  rawInput: Readonly<Record<string, unknown>>,
  resolveTool: ResolveTool = () => undefined,
  limits: InterpreterLimits = DEFAULT_INTERPRETER_LIMITS,
  startingSteps = 0,
  callStack: readonly string[] = [`${program.toolId}@${program.version}`],
  sharedIntents: ToolIntent[] = [],
  observationTimeCeiling?: string,
  initialState: Readonly<Record<string, ToolValue>> = {},
): ToolRunResult {
  const effectiveLimits = {
    ...limits,
    maxSteps: Math.min(limits.maxSteps, program.maxSteps ?? limits.maxSteps),
    maxOutputBytes: Math.min(limits.maxOutputBytes, program.maxOutputBytes ?? limits.maxOutputBytes),
  };
  const parsedTimeCeiling = observationTimeCeiling === undefined ? null : Date.parse(observationTimeCeiling);
  if (parsedTimeCeiling !== null && !Number.isFinite(parsedTimeCeiling)) {
    return { ok: false, error: "INVALID_TIME_CEILING", steps: startingSteps };
  }
  const runtime: Runtime = {
    limits: effectiveLimits,
    resolveTool,
    callStack,
    args: {},
    variables: {},
    intents: sharedIntents,
    dependencies: new Set(program.requires.map((dependency) => `${dependency.toolId}@${dependency.version}`)),
    timeCeilingMs: parsedTimeCeiling,
    state: initialState,
    stateUpdates: Object.create(null) as Record<string, ToolValue>,
    meter: { steps: startingSteps },
  };
  const initialIntentCount = sharedIntents.length;
  try {
    const unknownKeys = Object.keys(rawInput).filter((key) => !(key in program.inputs));
    if (unknownKeys.length > 0) throw new ToolRuntimeError("INVALID_INPUT");
    const args: Record<string, ToolValue> = Object.create(null) as Record<string, ToolValue>;
    for (const [name, type] of Object.entries(program.inputs)) {
      if (!(name in rawInput)) throw new ToolRuntimeError("INVALID_INPUT");
      args[name] = parseInput(type, rawInput[name], limits, runtime.timeCeilingMs);
    }
    const populatedRuntime: Runtime = { ...runtime, args };
    const rawPreconditions = program.precondition ?? [];
    const preconditions = typeof rawPreconditions[0] === "string" ? [rawPreconditions] : rawPreconditions;
    for (const precondition of preconditions) {
      if (!asBoolean(evalNode(precondition, populatedRuntime))) throw new ToolRuntimeError("PRECONDITION");
    }
    const value = evalNode(program.body, populatedRuntime);
    if (!checkOutput(program.output, value)) throw new ToolRuntimeError("OUTPUT_TYPE");
    if (program.kind === "pure" && populatedRuntime.intents.length > initialIntentCount) {
      throw new ToolRuntimeError("PURE_TOOL_EFFECT");
    }
    if (program.kind === "pure" && Object.keys(populatedRuntime.stateUpdates).length > 0) {
      throw new ToolRuntimeError("PURE_TOOL_STATE");
    }
    const outputBytes = new TextEncoder().encode(JSON.stringify(serializeValue(value))).byteLength;
    if (outputBytes > effectiveLimits.maxOutputBytes) throw new ToolRuntimeError("OUTPUT_LIMIT");
    return {
      ok: true,
      value,
      intents: [...populatedRuntime.intents],
      stateUpdates: { ...populatedRuntime.stateUpdates },
      steps: populatedRuntime.meter.steps,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof ToolRuntimeError ? error.code : "INTERPRETER_FAILURE",
      steps: runtime.meter.steps,
    };
  }
}

export function toolValueToJson(value: ToolValue): unknown {
  return serializeValue(value);
}

export function countProgramNodes(value: unknown): number {
  if (Array.isArray(value)) return 1 + value.reduce((total, item) => total + countProgramNodes(item), 0);
  if (typeof value === "object" && value !== null) {
    return 1 + Object.values(value as Record<string, unknown>).reduce<number>((total, item) => total + countProgramNodes(item), 0);
  }
  return 1;
}

export function validateProgramShape(program: ToolProgram, limits = DEFAULT_INTERPRETER_LIMITS): readonly string[] {
  const errors: string[] = [];
  const bytes = new TextEncoder().encode(JSON.stringify(program)).byteLength;
  if (bytes > limits.maxDefinitionBytes) errors.push("DEFINITION_SIZE");
  if (countProgramNodes({ body: program.body, precondition: program.precondition ?? [] }) > limits.maxNodes) errors.push("NODE_LIMIT");
  if (!Number.isSafeInteger(program.version) || program.version <= 0) errors.push("VERSION");
  if (program.toolId.trim() === "" || program.name.trim() === "") errors.push("IDENTITY");
  if (program.maxSteps !== undefined && program.maxSteps > limits.maxSteps) errors.push("DECLARED_STEP_LIMIT");
  if (program.maxOutputBytes !== undefined && program.maxOutputBytes > limits.maxOutputBytes) errors.push("DECLARED_OUTPUT_LIMIT");
  const forbidden = ["javascript", "shell", "sql", "wasm", "http", "fetch", "credential", "deploy"];
  if (program.requestedCapabilities.some((capability) => forbidden.some((item) => capability.toLowerCase().includes(item)))) {
    errors.push("FORBIDDEN_CAPABILITY");
  }
  return errors;
}

