# Background UIA InvokePattern probe for Windows

Run `powershell -NoProfile -ExecutionPolicy Bypass -File tools/background-uia/run.ps1` from the repository root in an interactive Windows 10/11 session. The script compiles `Program.cs` into a temporary directory using the built-in .NET Framework 4.x `csc.exe` and WPF UI Automation assemblies (no extra SDK or packages required) and removes the build directory on exit.

Leave the keyboard and pointer idle for about ten seconds. Each case opens two disposable Windows processes: a foreground typing window (`UIA probe - typing`) and a background target window (`UIA probe - target`, created with `ShowWithoutActivation`). Except in the stop case, the foreground process resolves the named button (`Increment probe counter`) only inside its own child window via `AutomationElement.FromHandle(targetHwnd)` before arming. There is no global input injection, clipboard use, foreground fallback or action retry.

The foreground process sends process-local `WM_CHAR` messages to its own `TextBox` before dispatch (`a`), 50 ms after scheduling `InvokePattern.Invoke()` (`b`) and after verification (`c`). `stop` omits the middle key. If focus is lost, typing is skipped and recorded. Both processes log window activation/deactivation events, and the foreground process monitors `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)` plus a 10 ms `GetForegroundWindow` / `GetCursorPos` / `TextBox.Focused` sampler through receipt of the audit.

`tools/background-uia/verdict.mjs` evaluates `outcome` and `isolation` independently. The `activate` negative control passes only if isolation fails, both windows report the focus switch, continuous monitoring catches the transient switch and the foreground field regains focus before the final check. An unexpected focus switch fails `cooperative` and `unknown` even if focus later returns.

A nonzero exit means a scenario failed its expected outcome or isolation check, or the probe could not collect evidence. For example, the two unexpected focus switches below make the full run exit with an error.

## Original device report

The following observations are from the original probe on Windows 11 Home (10.0.26300, AMD64, 125% display scaling), .NET Framework 4.x `csc.exe`. The probe has since gained a discovery timeout and stricter counter and pointer checks. Base `3f4dbd3`, `Program.cs` SHA-256 `01b2716620d4dfc27f3256335e1eaa306d3375f62c93c8efd279b4131bccb31e`.

| Case | UIA calls | Counter delta | Outcome | Isolation | Focus changes | Foreground text | Target text | Pointer movement observed |
| --- | ---: | ---: | --- | --- | --- | --- | --- | --- |
| cooperative | 1 | +1 | verified | FAIL | `winEvent=2`, `sampled=6`, `fg=deactivated`, `target=activated` | mismatch (`a`) | empty | no |
| activate | 1 | +1 | verified | FAIL (expected) | `winEvent=2`, `sampled=7`, `fg=deactivated\|activated`, `target=activated\|deactivated` | ac | empty | no |
| stop | 0 | 0 | stopped | PASS | none | ac | empty | no |
| unknown | 1 | +1 | uncertain | FAIL | `winEvent=2`, `sampled=29`, `fg=deactivated`, `target=activated` | mismatch (`a`) | empty | no |

### Key Windows 11 finding (contrast with macOS #298)

Unlike macOS `AXPress` on a cooperative AppKit button (#298), **Windows 11 UIA `InvokePattern.Invoke()` activated the target window even on a cooperative provider that never calls `SetFocus`, `SetForegroundWindow`, or `BM_CLICK`**:

- The `stop` case skips both UIA discovery and invocation. It checks the idle baseline. The other cases start monitoring after discovery, so the probe cannot establish whether discovery itself affects focus.
- **`InvokePattern.Invoke()` steals foreground across all tested provider/caller variants on Windows 11 (10.0.26300)**:
  1. Standard WinForms `Button` (Win32/MSAA bridge `BM_CLICK`);
  2. Custom WinForms `IRawElementProviderSimple` + `IInvokeProvider` (`CooperativeUiaButton`, zero `BM_CLICK`/`SetFocus`), called via both managed `UIAutomationClient.dll` and native COM `CUIAutomation` (`IUIAutomationInvokePattern::Invoke`);
  3. Native windowless WPF `Button` (`ButtonAutomationPeer`, `ShowActivated=false`), both from the foreground process and from an independent third background process.
- **DPI awareness note**: calling `SetProcessDPIAware()` at startup was required on a 125% display; without it, loading `UIAutomationClient` switched the process from virtualized 96 DPI to physical coordinates mid-run, making `GetCursorPos` jump by `1.25×` (`627,439 -> 784,548`) without actual pointer movement.
- **Timeout & no-retry behavior (`unknown`)**: withholding the `verify` reply caused the 400 ms timer to expire and record `outcome=uncertain` with `1` UIA call (zero retries), while the separate `audit` confirmed `counterDelta=+1`.
- **Negative control (`activate`)**: passed (`isolation=FAIL` as expected); `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)` and the 10 ms sampler caught the transient activation even though focus returned to the typing window before the final check.

### Implications for Beyond v0.7.0

On Windows 11, background control of native desktop apps cannot assume UIA `InvokePattern.Invoke()` is non-activating. Future Windows background-control experiments should either fail closed immediately on `EVENT_SYSTEM_FOREGROUND` transitions or use an isolated desktop / app-specific protocol (such as the experimental background browser in #147) rather than UIA `InvokePattern`.

These results cover Windows 11 (10.0.26300) with process-local `WM_CHAR` input. They do not establish hardware keyboard routing, behavior on Windows 10, or isolation for other UIA patterns. Pointer motion between 10 ms samples can go undetected.
