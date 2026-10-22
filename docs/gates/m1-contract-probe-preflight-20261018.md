# M1 contract-probe preflight diagnosis

Date: 2026-10-18. This records the first invocation of the contract probe before the live batch.

The initial report is [`m1-contract-probe-20261018.json`](m1-contract-probe-20261018.json). It shows four failed driver decisions and no provider-reported usage. The report's generic error label alone did not establish whether a request reached the provider.

An offline replay used the production `ProviderSolverDriver` with a fake fetch transport. At the original 4,096 total-token admission cap, all four fixed cases threw `admitted run token budget cannot fit the provider prompt and one output token`; fake transport invocation count was zero for every case. The minimum total admission needed to reach the transport was 4,201, 5,087, 4,485 and 4,473 respectively. Therefore the initial invocation sent zero provider requests, generated no model responses and incurred no provider usage.

The probe now distinguishes responses from local preflight rejections and admits each case at a fixed 6,144 total-token ceiling. The production driver subtracts its conservative prompt estimate and framing before setting provider output tokens. The four-case admitted batch ceiling is 24,576 tokens, with one decision per case and no retries. Focused deterministic tests verify that all four requests reach a fake transport and that preflight failures are reported as not sent. This diagnosis is not model calibration evidence.

## Corrected live batch

The corrected batch is [`m1-contract-probe-20261018-r2.json`](m1-contract-probe-20261018-r2.json): all four provider responses arrived, but only 2/4 actions passed. The host-inferred `job.run` step and host-materialized dispatch bookkeeping passed. Workspace path validation failed; the nested-dispatch fixture received a tool action instead of a dispatch. Provider usage was 4,323 input + 3,858 output tokens. The gate remains failed, so the plan's stop condition is active: no full calibration trajectory and no further provider requests in this batch. This report lacks the exact tool/path categories for those failures; the probe now records redacted action summaries for a future authorized batch.

One budget anomaly also needs offline resolution before another provider batch: the nested-dispatch case reported 2,742 output tokens, while replaying the same fixed request through the production driver with fake transport shows that the provider request's `max_tokens` field is 1,660 at the 6,144 total admission cap. Its reported total (1,053 input + 2,742 output = 3,795) remained below 6,144, but the reported output exceeded the requested output limit. Treat this as a provider limit/usage-semantics mismatch to investigate; this four-case run does not establish a hard output-token ceiling.
