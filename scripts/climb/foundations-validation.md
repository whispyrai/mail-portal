# Foundation grading and verification

## Score replay

`climb.mjs score <n>` reads kept runs or the archived reports. It writes the absolute score and the previous-round comparison to `scores.json`. Set `CLIMB_EVIDENCE` to a scratch copy of the archive and `CLIMB_HOME` to an empty scratch folder to replay from reports without changing the archive or calling a grader.

The comparison uses inclusive noise bands.

| Measure | Band |
| --- | ---: |
| Two-grader job mean | ±0.50 |
| Job mean across four or more role/grader scores | ±0.35 |
| Individual role/grader score | ±1.00 |
| L1–L4 and L9 | ±0.20 |
| Other lines except L12 | ±0.35 |
| L12 | ±0.60 |
| 26-job mean | ±0.15 |

A two-grader job move above 0.50 through 1.00 requires a grader observation naming what changed. Without one it stays marked as noise and carries `needsCorroboration`. Put reviewed observations in the current evidence folder's optional `job-signals.json` as `{ "J2": "rep.opus reported X last round and Y this round." }`. Scores from different sets of contributing runs are displayed as unavailable for comparison. An unscored line stays unscored.

The trend verdict counts noise in the 26-job mean as zero. Its three-round gain sums the adjacent signal moves and requires three comparable pairs. The pass bars remain the absolute job and line scores plus the machine gates.

### Validation against v6–v15

I compared the nine adjacent pairs of saved `scores.json`, matching each job and line by its scoring role/grader. I used the eight jobs described as mostly untouched in `foundations/criticism.md` as a control and the five touched or AI jobs as a sensitivity check. The v6–v15 archive provides no same-build repeats, so the counts check the proposed bands against observed changes. They cannot establish a statistical confidence interval.

- In the eight control jobs, 67 of 72 adjacent job moves fell inside their numeric bands. The five exceptions were 0.75-point moves. All five entered corroboration review. The individual ±1.00 band absorbed 177 of 180 matched moves.
- In the five touched or AI jobs, 22 of 45 adjacent job moves cleared the bands automatically and another nine qualified for corroboration review. The individual band flagged 67 of 144 changes.
- L1–L4 and L9 had 38 of 45 adjacent moves inside ±0.20. The eight intermediate lines had 50 of 70 comparable moves inside ±0.35. L12 had five of nine inside ±0.60. L13 changed contributing runs in both v13→v14 and v14→v15.
- I kept the numeric bands. The control outliers support the existing requirement for a grader observation before crediting modest two-grader moves. The changing builds prevent treating every line excursion as an estimate of grader variance.

| Ending round | 26-job mean | Change from previous round | Classification |
| --- | ---: | ---: | --- |
| v6 | 8.31 | | |
| v7 | 8.21 | −0.10 | Noise |
| v8 | 8.46 | +0.25 | Signal |
| v9 | 8.46 | 0.00 | Noise |
| v10 | 7.96 | −0.50 | Signal |
| v11 | 8.29 | +0.33 | Signal |
| v12 | 7.77 | −0.52 | Signal |
| v13 | 8.17 | +0.40 | Signal |
| v14 | 8.15 | −0.02 | Noise |
| v15 | 8.39 | +0.24 | Signal |

The endpoint change is +0.08, inside the mean band. Comparing endpoints, J11 (+1.35), J20 (−0.75), J25 (+0.54), L3 (+0.29) and L11 (−0.51) clear their bands without corroboration. Some underlying defects are tied to the grading setup, including J20's missing practice image.

Replaying all ten v15 reports produced a checkpoint at 8.39. The three-round signal gain was +0.64. G22 and G23 remained red. The v14→v15 job signals were J25 (+1.69), J23 (−1.25) and J26 (+2.75) before manual review. The reviewed replay also credited J2 (+1.00, per-seat prices and walkthrough included in the first draft), J9 (+0.55, verification surfaced in the Inbox), and J11 (−0.65, the Brief omitted the reservations sheet). L8 (+0.55), L12 (+1.44) and L14 (+0.38) were line signals.

## Grading setup

| Job | Archived evidence | Verified setup |
| --- | --- | --- |
| J6, phone jobs | Both v15 reps reported the 390 px check and the absence of a real on-screen keyboard. Their run config had a desktop Chrome user agent. | At 390 px the tab reports Android Chrome, a coarse pointer and one touch point. The tap tool emitted a browser touch event. Restoring 1440 px reinstated desktop UA and zero touch points. Native keyboard occlusion and push delivery remain untested. |
| J22, install | Both v15 admins scored installation instructions without a button. The browser config was headed and isolated. | On the v15 build the manifest returned 200, Chromium reported `in-incognito` and no `beforeinstallprompt` fired. The prompt tells the grader to check the platform-specific instructions for regular Chrome and record installation as untested in the isolated context. |
| J22, notifications | Both v15 admins reported blocked notifications. | The admin setup grants the app origin permission in both isolated contexts. The dry probe read `granted` for the practice origin and `default` in a control context. An actual subscription and push delivery were outside the probe. |
| J13, presence | v15 shared.sol described testing with only Ibrahem. Both graders could see the earlier response attribution. | Hesham and Ibrahem each signed in to the same contact@ thread with independent sessions. Ibrahem's view did not display a live teammate label during the probe. The prompt now gives the grader both sessions to run the check. |
| J15 and J18, links and thumbnail | v15 producer.sol hit browser errors at both practice domains. producer.opus saw the brown gradient. | The practice URLs open a local cutdown note and a transfer page. Chrome downloaded a valid PDF. Rebuilding and parsing the seed MIME verified the new 720×404 inline title card and the existing 18 MiB PDF attachment. The new card appears on the next seed cut. |
| J20, images | v11 reports penalized the absent Load images control after the rubric changed. Both v15 reps hit a missing image on the seeded Cityscape newsletter. | The prompt explicitly asks for automatic loading. The v15 app's authenticated mail-image route returned the local banner as a valid PNG. The browser continues to use the app route for the image. |

Each saved v15 rep and admin run has a different restored state path, including rep.sol and admin.opus, which reused lane 2. v15 rep reports saw price from the default practice policy, and admin reports saw a demo-first draft after saving company notes. J2 and J26 exercise independent states. J20 was an outdated grader expectation and its existing scoring text calls for immediate images. Neither requires a scorecard edit.

## Invariant suites

Run `node scripts/climb/gates/foundation-invariants.mjs` to see which foundations have a green suite. Pass foundation IDs as positional arguments to select specific suites. The gate finds the named `<suite>.test.{ts,tsx,mjs,js}` under `app/`, `workers/`, `shared/`, or `scripts/`, runs matching files through Node's test runner, and exits nonzero on any failure. A suite with no matching files reports `not built`. The output assigns no green status to missing suites. A dry fixture run exercised all three outcomes and exited 1 for the deliberately failing suite.
