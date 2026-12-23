# Cost and capacity measurement

Pricing catalog version `2026-12-22.1` is implemented in `src/shared/model-catalog.ts` and linked to the official provider pages. The fixture profile is reproducible with `npm run profile:fixture`; it performs no network or model call.

The release fixture measured 38,865 bytes, 141 object records, 839 scalar fields, five report periods and five comparison references per period. A 1,000-pass local traversal took 122.052 ms (0.122052 ms per pass) on the release workstation. The timing measures local fixture processing only.

At the versioned list rates, the example 5,000-input/1,000-output Astra turn costs $0.08000000. The founder reservation covers 40,000 input tokens including schema and overhead, plus 16,000 output tokens, for $0.96000000 within the separate $1.00 monthly paid-model ceiling. The adapter caps the serialized founder request at 38,000 UTF-8 bytes. Eight example Workers AI 20B turns of 1,000 input and 200 output tokens total $0.00208000 of economic consumption and 189.0928 neurons. Credits never expand either ceiling.

A 252-session projection counts every fixture object and byte each session, giving 35,532 rows and 9,793,980 payload bytes before indexes and SQLite overhead. The application ceiling remains 250,000,000 bytes. Actual usage and unresolved exposure govern available capacity.
