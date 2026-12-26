# Disposable Electron agenda and quotes check

This opt-in Linux check runs the app's local command parser, review panel, Stop button and X11 input driver against the repository's workshop (`agenda`) and procurement (`quotes`) fixtures. Playwright submits fixed commands and operates the panel. The app clicks and types into the isolated fixture form. The verifier counts the form's submit events separately from its final stored value and emits normalized `evidence` (`outcome`, `isolation`, `reason`, `dispatched`, `category`).

From a trusted checkout on Debian 13 x86-64, install the locked dependencies and Electron distribution. Use a non-root account with unprivileged user namespaces, Bubblewrap, Xvfb, xauth, XTest, Electron's system libraries, fonts and GNU timeout. Tested with Node 24 and Electron 45.7.0.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node -e "require('electron')"
sh tools/isolated-workflow/check.sh
```

The first two commands may download dependencies. Set ELECTRON_OVERRIDE_DIST_PATH to a trusted matching Electron distribution to reuse it. Each scenario starts a new Bubblewrap process with a private network, PID namespace, temporary home, X server and Electron profile. The runner mounts system libraries and selected checkout paths read-only. It has no access to the host's X socket or personal profile. Chromium sandboxing stays on. A launch failure or a 45-second timeout fails the test. The launcher does not rerun the task.

| Scenario | Expected observation (`agenda` / `quotes`) |
| --- | --- |
| normal, restart | All confirmations approved, exactly 1 submit event, matching draft (`evening` / `Cedar` `$387`) in a clean profile |
| stop | Stop at the Save review. Submit count is 0. A delayed approval does nothing both when idle and during a new review for the same Save |
| limit | The harness stops before Save at the pre-save step cap. Zero form submissions |
| duplicate | The same Save is approved twice on purpose. Both submissions are counted (`submits=2`) and the one-submit check rejects the final result (`outcome=failed`, `reason=duplicate-save`) |
| display-loss | Lose the display while Save awaits approval. Electron exits and the last observable count was zero (`outcome=stopped`, `category=session-terminated`, `dispatched=false`) |
| lost-result | After the app reports completion, lose the display before reading the form. Report `outcome=unknown` (`dispatched=true`) without retrying |

For one scenario, use `sh tools/isolated-workflow/run.sh agenda stop` or `sh tools/isolated-workflow/run.sh quotes normal` (or legacy `sh tools/isolated-workflow/run.sh stop` for `agenda`). A warning about the X11 socket directory being owned by the unprivileged user is expected inside the temporary filesystem.

The step cap counts approvals in this fixed local workflow. It does not impose a general limit on other tasks. These are trusted, scripted fixtures with no speech or remote model. This checks form events, not durable transactions or arbitrary untrusted desktop software. The second display-loss case deliberately discards verification after Done. Neither lost display has an observable final submission count.
