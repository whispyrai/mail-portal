# G3R · every real body renders

Run the fixed 600-message sample or the full snapshot corpus. `--sample N` changes the sample size. `--snapshots` overrides `~/climb/mail/snapshots/real-v9`. G3R is opt-in and does not change the default fixture gates.

```bash
export TMPDIR="$HOME/climb/tmp"
export CLIMB_GATES_PORT=5491
umask 077
mkdir -p "$HOME/climb/mail/scratch/rendering"
systemd-run --user --property=UMask=0077 --setenv=PATH="$PATH" --setenv=HOME --setenv=TMPDIR="$TMPDIR" \
  --setenv=CLIMB_GATES_PORT="$CLIMB_GATES_PORT" --working-directory="$PWD" \
  node scripts/climb/gates.mjs --only G3R --out "$HOME/climb/mail/scratch/rendering/sample/report.json"
```

Add `--full` before `--out` for every stored row. Each brand runs on the chosen port in turn. Use a distinct `CLIMB_GATES_WORK` and port for concurrent runs. Set `CLIMB_GATES_SOURCE` to an archived source directory with its dependencies installed to compare versions. The harness builds a copy and serves the production bundle locally. It restores a fresh snapshot for each brand and verifies per-mailbox row counts. It only changes mailbox grants in the restored copy if the original snapshot accounts cannot read those rows.

The sample allocates slots across brands by corpus size, then takes a seeded round robin across sender domains and folders. The full run does not deduplicate. Each worker keeps a browser page and navigates to the message with the app router. The current app opens the global Inbox reading pane by message ID. The older app opens its message deep link. If the route does not show the target row, the gate retries once in a new document and records the retry. The worker expands the exact message row, switches the browser's width and color scheme, and uses the viewer's image control when present. Chromium runs the eight combinations at 1440 × 900 and 390 × 844. Installed WebKit runs the four phone combinations. A missing WebKit install and a requested mode the UI cannot enter are recorded in coverage.

The gate reads frame geometry and text ranges from the browser even when the frame has an opaque origin. It checks overflow on both the app and frame, and uses the text's effective size after CSS zoom. It compares computed text color against the nearest solid, composited background. Gradients and image backgrounds are unknown. It flags frames taking more than 2 seconds to settle. That clock starts at the message navigation, image action, or viewport/theme change, depending on the variant. It does not read viewer telemetry. Console scoring excludes the exact exception injected by Playwright's service-worker shim in an opaque sandbox. Use `CLIMB_G3R_CONSOLE_ONLY=1` for a console and CSP recheck without layout scoring.

All browser requests outside the local origin are intercepted. Off-origin image attempts from the target frame are counted before deterministic local PNGs or reserved-domain 404s answer them. No sender host is contacted. This does not measure live sender uptime, and DOM probes cannot tell whether a stripped source would have shown useful content. The gate can also flag intentional code or entity examples in mail. The matrix reuses the loaded page and does not replace a cold navigation test at every viewport. Browser dark mode does not turn a light-only app into a dark app. Actual app theme is reported separately.

Each report gives per-class render counts and distinct message counts. The top three separate messages per class have screenshot paths when capture succeeds. Per-brand JSON under `gates/g3r` is checkpointed every 100 message passes and finalized at the end of each brand. These files and the screenshots contain private mail identifiers or contents. Keep them on the box. A farm job exiting 1 can be a completed failing gate rather than a worker crash. Read the report status and coverage to tell them apart.
