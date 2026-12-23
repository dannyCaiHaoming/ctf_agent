| Run | Solved | Status / Stop | Usage | Commit | Critic (notes / views / >8K / trunc) | Closures (zero-Critic?) | Solver disp | Refs deliv | P6 tested_non_exec (non-exec / terminal / denom / first seq) | recon.note denied | http.batch (ok/deny) | cb.create (ok/deny) | Denials (by tool:reason) |
| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- | ---: | --- | --- | --- |
| golden-run | unsolved | completed / completed | 16 | unknown | 0 / 0 / 0 / 0 | 0 | 0 | 0 | 0 / 0 / 0 | 0 | 0/0 | 0/0 | - |

### Replay metrics: run #1

| Source | Status |
| --- | --- |
| state | ok |
| completion | ok |
| audit | ok |
| progress | ok |
| modelCalls | ok |
| toolResources | ok |

| Section | Quality | Codes |
| --- | --- | --- |
| truncation | complete | - |
| jobBurn | complete | - |
| evidenceReadability | complete | - |
| scopeAndProvenance | complete | - |
| postCriticWrites | complete | - |
| stopReadiness | complete | - |
| knowledgeFunnel | complete | - |
| contextPressure | unavailable | field_absent |

| Metric | Value |
| --- | --- |
| truncation.totalCalls | 1 |
| truncation.lengthCalls | 0 |
| truncation.emptyOutputLengthCalls | 0 |
| truncation.byRole.coordinator.total | 1 |
| truncation.byRole.coordinator.length | 0 |
| truncation.emptyChildCompletions | 0 |
| jobBurn.admitted | 1 |
| jobBurn.maxToolJobs | 2 |
| jobBurn.exhaustedAtElapsedMs | n/a |
| jobBurn.maxSingleExecutionShare | 1 |
| jobBurn.postExhaustionHttpCalls | 0 |
| evidenceReadability.criticArtifactSourceDenials | 0 |
| evidenceReadability.criticLaterRecoveredReads | 0 |
| evidenceReadability.workspacePathDenials | 0 |
| evidenceReadability.beforeExecuteMismatches | 0 |
| scopeAndProvenance.refutationsMissingScope | 0 |
| scopeAndProvenance.testedNonExecEntries | 0 |
| scopeAndProvenance.supportedHypothesesFileOnly | 0 |
| scopeAndProvenance.openHypothesesWithoutTest | 0 |
| scopeAndProvenance.staticAnalystZeroRefCaps | 0 |
| postCriticWrites.lastCriticSeqCount | 0 |
| postCriticWrites.postCriticEntryIds | 0 |
| postCriticWrites.postCriticClosedQuestionIds | 0 |
| postCriticWrites.skipReviewUsedWithActiveChannels | no |
| stopReadiness.status | ready |
| stopReadiness.stopReason | completed |
| stopReadiness.remainingMsAtStop | 60000 |
| stopReadiness.observableTokensUsed | 16 |
| stopReadiness.maxObservableTokens | 1000 |
| stopReadiness.zeroCandidateEarlyStop | yes |
| stopReadiness.activeChannelsAtStop | no |
| knowledgeFunnel.installedRefs | 2 |
| knowledgeFunnel.suggested | 1 |
| knowledgeFunnel.delivered | 1 |
| knowledgeFunnel.read | 1 |
| knowledgeFunnel.suggestedDelivered | 1 |
| knowledgeFunnel.suggestedRead | 1 |
| knowledgeFunnel.rates.delivery | 0.5 |
| knowledgeFunnel.rates.read | 1 |
| knowledgeFunnel.postDeliveryEvents.newToolFamilies | 0 |
| knowledgeFunnel.postDeliveryEvents.workbookEntries | 1 |
| knowledgeFunnel.postDeliveryEvents.hypothesesWithTest | 0 |
| knowledgeFunnel.appliedProxyObserved | no |
| contextPressure.maxPromptTokens | n/a |
| contextPressure.totalCacheReadTokens | n/a |
| contextPressure.callsWithPromptUsage | n/a |
| contextPressure.promptUsageUnavailableCalls | n/a |
| contextPressure.minEffectiveMaxTokens | n/a |
| contextPressure.maxTokensUnavailableCalls | n/a |
| contextPressure.invalidEngineMaxTokensCalls | n/a |
| contextPressure.compactionCalls | n/a |
| contextPressure.contextPressureEvents | n/a |
