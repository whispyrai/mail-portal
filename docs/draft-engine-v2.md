# Draft engine v2

The application generates suggestions, not messages ready for dispatch. Nothing in drafting writes a compose draft, creates an Outbox job or sends mail. The composer applies an automatic suggestion only while it is still empty and ignores a late result after editing or cancellation.

## Integration

| Entry | Contract |
|---|---|
| Inbound People label queue | Current Inbox message labelled `needs_reply` warms the suggestion. The worker rechecks that the message is still the newest before starting. |
| `GET /api/v1/mailboxes/:mailboxId/ai/conversations/:id/draft-availability` | `{availability:"automatic"\|"manual"\|"hidden"}`. Optional `messageId` and `threadMailboxId`. Cross-mailbox reads require access to both mailboxes. |
| `POST /api/v1/mailboxes/:mailboxId/ai/draft` | Drafts a reply, follow-up, new message or selected text. `automatic:true` picks the latest inbound only. An explicit human reply can return `nothing_to_answer` with `canWriteAnyway`; `writeAnyway:true` retries. Hard exclusions such as bulk mail and Junk stay excluded. |
| `GET /api/v1/mailboxes/:mailboxId/waiting/drafts` and the existing all-inboxes equivalent | Unchanged `{drafts:[{mailboxId,id,text,body}]}` contract. The first ten rows warm concurrently. A newer inbound invalidates the follow-up. Unavailable suggestions are omitted. |
| `GET/PUT /api/v1/mailboxes/:mailboxId/ai/greeting` | Reads or updates a short Inbox greeting. Personal owners and admins can update it. An unset greeting learns from recurring openings in sent history. |
| `workers/lib/ai/opening-line.ts` | B's Bulk Compose route supplies existing exchange evidence and the owner's message. The output is a checked line or an abstention. |

The header gate shares existing machine-mail and People triage signals. The writer sees chronological US/THEM evidence, the human on the other side, the company notes and at most three style examples. Same correspondent and language come before recency. The current retrieval uses sent text, without an embedding lookup. A cached Brief can suggest open items. Claims still need support from company notes, the owner's prompt or the correct side of the thread.

The writer gets one plan-and-write request. A separate model checks the actual body for facts, missed asks, language, company policy and side. An optional rewrite runs within the same 9.5-second engine budget. Exact sentence removal is permitted only for an identified unsupported claim if the remaining checked answer still has content. If no checked answer lands, hold the suggestion. The mailbox signature belongs to Compose. Highlighted blanks persist into saved drafts and must be completed or removed before Send.

The selected result keys on the writer and judge, signature, thread, style examples and regeneration ID. There is no voice-card model call or scheduled voice fit. Existing R2 voice data is left untouched. No slice E database migration is needed. The draft model pair is provisional until the full net passes.

## Running the measurements

On the practice machine, run `scripts/climb/gates.mjs --only G21,G22` under user systemd with the real voices file and repeat-judge environment set. Use stand-in ports above 5510. G21 charges the background and Waiting paths in its monthly projection. G22 retains blind style and sign-off scoring against independent sent examples.

Run `--only G23` once with `CLIMB_G23_SPLIT=dev` and again with `CLIMB_G23_SPLIT=hold-out`. `inventory` counts and deduplicates without provider calls. G23 inventories across snapshot revisions, holds the same threads together, and tests all inbound header-gate candidates, engaged outgoing threads, and a stable sample of hard-gated inbound and one-sided outbound threads. Known practice regression fixtures are reported separately. Use `CLIMB_G23_BRAND_LIMIT` only for a smoke run, which cannot produce a passing gate. `CLIMB_G23_MODEL=qwen|gpt|scout` and `CLIMB_G23_JUDGE=qwen|gpt|scout` select candidate model pairs for dev comparisons. Final hold-out results are aggregates, with split Opus votes resolved by Codex. Provider results and fixture outputs belong only in private scratch, never in the repo.

To build the owner labelling form, run `node scripts/climb/g23-labels.mjs OUTPUT.html [dev.json]`. The private answer key is adjacent to the page. Grade the export with `node scripts/climb/g23-calibration.mjs g23-labels.json OUTPUT.html.key.json`. The target is 22 agreements out of 25. Save the calibration command’s JSON summary and set `CLIMB_G23_CALIBRATION` to that file for a scored hold-out run.
