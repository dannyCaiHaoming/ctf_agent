# M1 action-contract probe

Run the bounded, one-action contract probe before starting a calibration trajectory:

```sh
npm run cli -- m1-contract-probe --profile config/release-profile.m1.example.json --report runs/m1-contract-probe/report.json
```

The probe sends exactly one `ProviderSolverDriver.decide` request for each of four fixed historical request states: workspace path leakage, `job.run` step identity, invented nested dispatch shape, and model-authored hash/ref/ID/budget bookkeeping. It parses each response with the production `SolverActionSchema` and sends compact dispatch proposals through the same host materializer used by `SolverLoop`. It never executes a returned tool or starts a `SolverLoop`. There is no retry path.

The report contains attempt count, per-case validity and reason, provider-reported usage, model identity, prompt-template version, tool-manifest version, probe and fixture versions, and the aggregate gate. Provider error details and credentials are excluded. `--report` must name a new file; an existing path is not overwritten.

The gate requires at least 90% valid actions and all four historical cases to pass. Since this batch contains four cases, in practice all four must pass. If the gate fails, stop provider requests and review the recorded results before approving another batch.

Fake-driver tests are deterministic contract coverage only. They do not count as provider calibration or prove real-model acceptance.
