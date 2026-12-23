import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";

const briefingText = await readFile(new URL("../examples/briefing.json", import.meta.url), "utf8");
const casesText = await readFile(new URL("../examples/cases.json", import.meta.url), "utf8");
const briefing = JSON.parse(briefingText);
const cases = JSON.parse(casesText);

function measure(value) {
  const result = { objects: 0, arrays: 0, scalarFields: 0, arrayItems: 0 };
  const visit = (node) => {
    if (Array.isArray(node)) {
      result.arrays += 1;
      result.arrayItems += node.length;
      node.forEach(visit);
    } else if (node && typeof node === "object") {
      result.objects += 1;
      for (const child of Object.values(node)) visit(child);
    } else result.scalarFields += 1;
  };
  visit(value);
  return result;
}

const briefingCounts = measure(briefing);
const casesCounts = measure(cases);
const iterations = 1_000;
const started = performance.now();
let checksum = 0;
for (let index = 0; index < iterations; index += 1) {
  checksum += measure(briefing).scalarFields;
}
const cpuMs = performance.now() - started;

const founderFixtureNanodollars = 5_000 * 8_000 + 1_000 * 40_000;
const workers20bFixtureNanodollars = 1_000 * 200 + 200 * 300;
const workers20bFixtureNeurons = 23.6366;
const boundedWorkerTurns = 8;
const session = {
  founderFixtureUsd: (founderFixtureNanodollars / 1e9).toFixed(8),
  founderWorstBoundUsd: "0.96000000",
  workersAi20bEightTurnEconomicUsd: (workers20bFixtureNanodollars * boundedWorkerTurns / 1e9).toFixed(8),
  workersAi20bEightTurnNeurons: (workers20bFixtureNeurons * boundedWorkerTurns).toFixed(4),
  paidModelMonthlyCeilingUsd: "1.00",
};

const conservativeYear = {
  sessions: 252,
  estimatedRows: briefingCounts.objects * 252,
  estimatedPayloadBytes: Buffer.byteLength(briefingText) * 252,
  projectStorageCeilingBytes: 250_000_000,
};

console.log(JSON.stringify({
  scheduleVersion: "2026-12-22.1",
  measured: {
    briefingBytes: Buffer.byteLength(briefingText),
    casesBytes: Buffer.byteLength(casesText),
    briefing: briefingCounts,
    cases: casesCounts,
    reportPeriods: 5,
    marketReferencesPerPeriod: 5,
    traversalIterations: iterations,
    traversalCpuMs: Number(cpuMs.toFixed(3)),
    averageTraversalCpuMs: Number((cpuMs / iterations).toFixed(6)),
    checksum,
  },
  estimatedFullSession: session,
  conservativeYear,
  externalCalls: 0,
  paidCalls: 0,
}, null, 2));
