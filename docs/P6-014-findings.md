# P6-014 findings: close P6-007's test-coverage gaps

**Verdict: PASS.** Tests only, no production code. Implemented and first reviewed with DeepSeek
V4.1 Flash through `agent-team/`, then checked and shortened by the coordinator.

| Criterion | Proof (mutation, then reverted) |
|---|---|
| Removing the abuse flag for `kind=item` fails a server test | Skipping the write for `item` fails exactly the item abuse test |
| One failing `add-custom-product` test leaves the others green | A probe that queues a result and throws: 1 failure with the fix, 2 without |
| A packaged-only field on a `CUSTOM` product fails the test | Removing the `!isCustom` gate fails the new `CUSTOM` case; a `PACKAGED` control keeps the ID list honest |

**Simplicity & maintainability:** nothing left; comments shortened after review.
**Design & usability:** no visible change.
**Open questions:** none.
