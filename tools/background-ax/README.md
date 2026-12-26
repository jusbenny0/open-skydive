# Background AXPress probe for macOS

Run `sh tools/background-ax/run.sh` from the repository root in an interactive macOS session with `swiftc` and Accessibility access. The probe checks trust without requesting permission. It runs only when invoked and stops at the first unexpected result.

Leave the keyboard and pointer idle for about ten seconds. Each case opens two disposable AppKit processes. Setup brings the typing window forward. The negative control deliberately takes focus briefly. The foreground process finds the named button only in its own child's window. There is no global input injection, clipboard use, foreground fallback or action retry.

The foreground process sends local AppKit key events before dispatch, 50 ms after scheduling the press and at completion. Stop omits the middle event. If focus is lost, the probe skips typing and records the loss. It reports only matching fixture text or `mismatch`. Both processes log activation and key-window changes. The foreground also samples focus and pointer position every 10 ms through receipt of the audit.

`outcome` describes the counter action. `isolation` checks focus, typing and pointer observations separately. The `activate` case passes only if isolation fails, both windows report the switch and the foreground field regains focus. An unexpected switch fails the cooperative case even if focus returns.

## Local device report

macOS 27.4 (26D5036g), arm64, Swift 6.4.4. Base `a88d220`, probe source SHA-256 `4c2f43c4063ab31509474448fda85691f4de50e0d9ba06e4578a31bba38741a0`. Three consecutive runs produced the same results. The table shows one run.

| Case | AX calls | Counter delta | Outcome | Focus changes | Foreground text | Target text | Pointer movement observed |
| --- | ---: | ---: | --- | --- | --- | --- | --- |
| cooperative | 1 | +1 | verified | none | abc | empty | no |
| activate | 1 | +1 | verified | target gained key and became active, then returned focus | ac | empty | no |
| stop | 0 | 0 | stopped | none | ac | empty | no |
| unknown | 1 | +1 | uncertain | none | abc | empty | no |

All three AX calls in each run returned success. During `activate`, the foreground window resigned key, became inactive, skipped `b`, then regained key and became active. The final focus check alone would have missed the interruption.

`stop` cancels a queued local request before dispatch. In `unknown`, the child withholds the verification response. The test requires the 400 ms verification timer to expire and the caller to record an uncertain outcome. A separate audit then reads the counter without changing that decision.

## Expanded scenarios (`toggle`, `duplicate`, `window-replaced`)

In addition to the original four `AXPress` button cases (`cooperative`, `activate`, `stop`, `unknown`), the probe now covers:

- `toggle`: cooperative `AXCheckBox` toggled via `AXPress` and verified independently via `AXValue` read-back (`0 -> 1`).
- `duplicate`: two identically titled checkboxes without unique disambiguation; preflight fails closed before dispatch (`outcome=failed`, `reason=ambiguous-control`, `attempts=0`, `isolation=preserved`).
- `window-replaced`: target closes its pinned window and opens an identically titled replacement (`CGWindowID` changes) before dispatch; preflight fails closed (`outcome=failed`, `reason=window-replaced`, `attempts=0`, `isolation=preserved`).

### Expanded local device report

macOS 26.7.3 (25G342), arm64. Base `0eb0ffd`.

| Case | Dispatched | Attempts | Counter delta | Outcome | Isolation | Reason | Foreground text | Target text | Pointer moved |
| --- | --- | ---: | ---: | --- | --- | --- | --- | --- | --- |
| cooperative | true | 1 | +1 | verified | preserved | effect-observed | abc | empty | no |
| toggle | true | 1 | +1 | verified | preserved | effect-observed | abc | empty | no |
| activate | true | 1 | +1 | verified | lost | effect-observed | ac | empty | no |
| stop | false | 0 | 0 | stopped | preserved | stopped-before-dispatch | ac | empty | no |
| unknown | true | 1 | +1 | unknown | preserved | verification-timeout | abc | empty | no |
| duplicate | false | 0 | 0 | failed | preserved | ambiguous-control | ac | empty | no |
| window-replaced | false | 0 | 0 | failed | preserved | window-replaced | ac | empty | no |

These results cover AppKit button and checkbox controls with process-local AppKit input. They do not establish hardware keyboard routing, isolation for arbitrary third-party apps, or production Stop behavior. Pointer motion between 10 ms samples can go undetected.
