# A workshop for agent-built tools

Implement actual runtime tool creation. A member can notice a need, design a new reusable operation, test it on examples, use it immediately where safe, offer it to others, evaluate it and improve or replace it without a Codex session, human approval, new cloud resource or redeployment. The software must support new combinations the original developer did not anticipate.

## Authoring and execution

Expose `draft_tool`, `validate_tool`, `test_tool`, `register_tool`, `find_tools`, `inspect_tool`, `run_tool`, `fork_tool`, `propose_adoption`, `deprecate_tool` and `report_tool_failure`. Return compact typed results with IDs and revisions. Permit a worker to ask another worker to build a tool. Keep catalogs paginated. Supply descriptions and schemas on demand instead of adding every tool to every model prompt. The cooperative owns every registered version.

Each immutable version records a stable tool ID, version, digest, creator, purpose, input and output types, preconditions, program, dependency digests, requested capabilities, upper resource bounds, expected benefit, risk, tests, evidence and retirement history. Never inherit another worker's private data or identity from a tool. A tool may generate proposed new tools as typed data. Generated definitions re-enter validation as untrusted drafts.

Implement a small typed language for calculations and workflows, represented as a validated JSON syntax tree. Workers are the authors. Support user-defined named parameters, local variables, bounded lists and records, fixed-point math, comparisons, conditions, rolling statistics, map, filter, sort, reduce, time-window joins, rule tables, scoring, branching and calls to pinned tools. Support multi-stage workflows with bounded named state, review points and event conditions on the trusted scheduler. Allow composition of existing permitted capabilities through typed intents. Give precise errors and a machine-readable list of available operations, types and costs.

Use a total interpreter with fixed semantics, no ambient authority and explicit step counting. Reject unknown operations, cyclic references, recursion, unbounded repetition, invalid precision, unsafe keys, oversized data, future observations, unknown time sources and nonfinite values. No dynamic JavaScript, shell, arbitrary SQL, WebAssembly uploads, arbitrary packages, unrestricted URLs, credential access, deployment rights or edits to the interpreter. No runtime code generation for the Worker itself. Proposals for a missing primitive can appear in an operator-visible backlog without automatic deployment. Keep test inputs synthetic or properly scoped, and treat model-generated text and labels as untrusted.

## Degrees of autonomy

| Kind | The creator can do this immediately | Additional requirements |
| --- | --- | --- |
| Pure calculator or research transform | Test and run it within the caller's existing read rights and budget. Share the exact tested version for voluntary reuse | No outside effects. Another worker runs it under that worker's own permissions |
| Stateful analysis | Maintain bounded named state, backtest or compare on historical observations available at each decision | Storage and scheduler quotas, provenance, isolation, no private-data promotion. Automatic recurring use needs a mandate |
| Workflow with effects | Draft and exercise it in a no-effect simulation. Return typed proposals for such actions as requesting a task, scheduling work or proposing a paper order | A current mandate or direct assembly approval must cover the exact version, triggers, scope, budget, expiry and allowed actions. Every effect passes through the existing coordinator |
| New capability outside the language | Draft a request, document a use case and test specification | No access until a separately authorized software change adds a vetted primitive |

Never require a human to approve a valid tool inside these boundaries. An operational mandate can authorize automatic action on behalf of a responsible member within its explicit bounds. A workflow may generate an order proposal, never vote, impersonate a member, grant itself permissions, alter the electorate, modify its mandate, authorize its own dispatch or submit directly to Alpaca. Registry publication alone grants no authority.

## Effects on others

Apply `ETHICS.md` to a materially new operational use. A tool author must identify who benefits, who could lose options, which data and resources the tool consumes, and a safer alternative if one exists. Keep ordinary pure calculations available within existing rights. A change of recipient, data use or real-world effect can trigger a new review even with unchanged code. A tool cannot clear its own ethical hold, invent consent, silence a concern or turn a hypothetical benefit into a permission.

## Validation, limits and review

1. Validate schema, types, data scope, lookback windows, dependency closure and worst-case resource bounds before execution. Declarations cannot understate costs or side effects. Classify by the strongest transitive effect. Run mandatory independent tests in addition to the author's fixtures. Include no-data, edge values, stale evidence, budget, pause, misuse and adversarial input tests. Test twice for deterministic replay.
2. Initial limits per root invocation are 16 KiB of definition per tool, 128 nodes per definition, 256 items per collection, depth 4 across tool calls, 2,000 total primitive steps including work per element, 8 KiB total output and four proposed external intents. Charge sorting, nested operations, calls and output size. Cap persistent tool state at 16 KiB per active version, with at most 32 active versions across the cooperative. Limit drafts to the shared storage and write budget. Keep historical replay definitions compact. Profile on the free runtime, reduce limits if required, and refuse oversized work before it starts. No fresh budget at a nested call or after a retry.
3. A version passes from draft to tested to available. A failed version stays inactive with a clear reason. Before real operational use, run a shadow trial on at least one representative replay session or equivalent deterministic fixture with provider effects intercepted. Compare with doing nothing and any incumbent on the same data. Report outcomes, limitations and costs. No manufactured performance guarantee or mandatory profit test. Record the adopting mandate or vote for the exact digest. A different implementation or dependency requires retest and renewed approval for operational use.
4. At each use intersect the responsible member's current rights, the live mandate, the version's declared permissions, every nested caller's restrictions and the immutable external rules. Recheck prior to each proposed effect and after every asynchronous boundary. Use the same authorizations, reservations, idempotency, expiry, pause generation and current observations as a direct proposal. Validate output by destination. A permitted read cannot release a private input to an unauthorized audience. No writes, messages or orders survive a failed pure calculation. Reconcile already dispatched effects on interruption.
5. Journal each run's tool version, responsible member, permission revision, evidence IDs, input and output digests, cost, duration, result and rejection reason. Do not log secrets or private model reasoning. Keep a searchable dependency graph. Quarantine the offending version and disable dependents immediately on a safety violation, invalid output or resource overrun. Revoke schedules, invalidate outstanding derived proposals and retain the audit trail. Ordinary missing data returns a typed no-action result. Restore a known-good version only after validating its dependencies and current authority. Never reverse a previous order or expense through a tool rollback.

## Demonstration fixture

Implement the following synthetic demonstration plus an independently authored tool in the browser test. Do not install a strategy, role or tool in a new production fund. This illustrative calculator measures the relative spread in basis points, returns a fixed-point decimal, and illustrates the minimal expression format. A tool cannot decide to overrule the entry-spread gate. The production language must also support the operations above.

```json
{
  "name": "spread_bps",
  "version": 1,
  "kind": "pure",
  "inputs": {"bid": "positive_decimal", "ask": "positive_decimal"},
  "output": "decimal",
  "requires": [],
  "precondition": ["gt", ["arg", "ask"], ["arg", "bid"]],
  "body": ["div", ["mul", "20000", ["sub", ["arg", "ask"], ["arg", "bid"]]], ["add", ["arg", "ask"], ["arg", "bid"]]],
  "tests": [
    {"bid": "1.98", "ask": "2.02", "expected": "200.00"},
    {"bid": "2.01", "ask": "2.00", "error": "PRECONDITION"},
    {"bid": "0.00", "ask": "2.00", "error": "INVALID_INPUT"}
  ]
}
```

The registry supplies the remaining metadata at registration. In the demo a second member combines this calculator with a rolling statistic, tests the combination using dated data and proposes an alert policy. Show its adoption, a subsequent version rejected for exceeding its mandate, recall of the sponsor and a replay of the old decision. The original calculator remains available to other authorized members.
