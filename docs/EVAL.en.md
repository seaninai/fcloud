# Agent evaluation (`scripts/eval`)

> Chinese version: [EVAL.md](./EVAL.md)

Did changing a tool or a prompt actually make things better? Clicking through a few cases
cannot tell you: some cases passed already, some just fail differently now. These scripts run a
fixed case set against an fcloud environment, collect metrics, and put two runs side by side —
"before vs after".

Two commands:

```bash
# 1. Run once, write the result to results/before.json
EVAL_COOKIE=<your fc_sess> node scripts/eval/run.mjs \
  --base http://127.0.0.1:8000 --cases all --repeat 3 \
  --out results/before.json --label before

# 2. Compare the two runs
node scripts/eval/compare.mjs results/before.json results/after.json
```

---

## 1. Preparing `EVAL_COOKIE`

The scripts **never handle accounts or passwords**; they take one already-logged-in session
cookie (`fc_sess`).

1. Open the target environment in a browser (e.g. `http://127.0.0.1:8000/app`) and log in.
2. DevTools → **Application** → Cookies → pick the site → find `fc_sess` and copy its value
   (the whole `Cookie: fc_sess=...` header from any `/api/...` request in the Network panel works too).
3. Put it in an environment variable:

   ```bash
   # bash / Git Bash
   export EVAL_COOKIE='fc_sess=<pasted value>'
   # PowerShell
   $env:EVAL_COOKIE='fc_sess=<pasted value>'
   ```

**Never paste the cookie into an issue, PR, chat log or screenshot.** It is equivalent to that
account's login. The scripts will not print it either — logs only show a redacted form such as
`abcd…(39 chars hidden)`.

The cookie lives 7 days (Redis `auth:sess:<token>` TTL). Once expired the script reports
"login invalid or expired (get a fresh `EVAL_COOKIE`)" — just copy a new one.

> **Which environment**: the local stack started with
> `docker compose -f docker-compose.dev.yml up -d`, or a test environment you are authorized to use.
> **Do not run this against production**: every run creates real tasks and spends real model tokens.

---

## 2. Common commands

```bash
# Full set: 13 cases × 3 repeats
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases all --repeat 3 --out results/after.json --label after

# Only a few cases (cheapest when the prompt change only touches documents)
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases docx-from-attachment,pptx-pitch --out results/docx.json

# Reply "continue" once after a failure (the count is recorded separately)
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases all --repeat 1 --auto-continue --out results/ac.json

# Resume after Ctrl+C (skips cases already completed in the result file)
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases all --repeat 3 --out results/after.json --resume

# Keep the test conversations for debugging (they are deleted by default)
node scripts/eval/run.mjs --base http://127.0.0.1:8000 --cases web-landing --keep --out results/one.json

# Compare (write to a file, then paste into the PR)
node scripts/eval/compare.mjs results/before.json results/after.json --out results/diff.md
```

| Flag | Default | Meaning |
|---|---|---|
| `--base` | required | Target API root, e.g. `http://127.0.0.1:8000` |
| `--cases` | `all` | `all`, or a comma-separated list of case ids |
| `--repeat` | `1` | Repeats per case. **Use 3 for comparisons**: anything below 3 is flagged "small sample" in the table |
| `--out` | required | Result file (JSON). Directories are created; the file is written **incrementally** |
| `--concurrency` | `2` | Max concurrent tasks. The per-user limit is 2 (`LIMITS.maxRunningPerUser`); raising it only gets you 429s faster |
| `--auto-continue` | off | On failure / no task created, send one "continue" and record it separately |
| `--keep` | off | Keep the test conversations created by this run |
| `--resume` | off | Skip cases already marked `completed` in the result file |
| `--timeout` | `1500` | Seconds to wait per message. Timeouts are recorded as execution failures |
| `--label` | empty | Free-form label stored in the result file, used as the comparison title |

Submission rate: the API allows **6 submits per minute** (`submitsPerMinute`); the script
throttles client-side, so a full 36-submission run takes at least ~6 minutes. That is expected.

Exit codes: `0` all passed; `1` some case failed or errored; `2` bad arguments/env.

---

## 3. Case set (`scripts/eval/cases.json`)

13 cases across 8 categories:

| category | cases | What it checks |
|---|---|---|
| `web` | web-landing, web-redesign-followup | Build a site + a follow-up restyle |
| `game` | game-2048, game-snake | Interactive browser games |
| `docx` | docx-from-attachment | Read an attachment, produce a Word file |
| `pptx` | pptx-pitch | Multi-slide deck |
| `xlsx` | xlsx-budget, xlsx-from-attachment | Spreadsheet / formulas / edit an attachment |
| `report-chart` | report-chart | Data report with a chart |
| `chat-answer` | chat-solve-math, chat-explain-concept | **Negative cases**: answer in chat, do not build |
| `image-followup` | image-color-followup | Read an image in chat, then follow up with a site |
| `image-followup` | multi-turn-images-combine | Images across turns: a second image in the follow-up; both must be visible (chat answers only) |

Case fields:

```jsonc
{
  "id": "docx-from-attachment",          // unique
  "category": "docx",
  "prompt": "…",
  "attachments": ["sample-report.docx"], // optional, relative to scripts/eval/fixtures/
  "followUp": "…",                       // optional, second message (tests follow-ups)
  "followUpAttachments": ["sample-accent.png"], // optional, attachments on the follow-up message
  "expect": {
    "mustBuild": true,                   // whether a task must be created (false for negative cases)
    "deliverableType": "docx",           // site / docx / xlsx / pptx / video / none
    "keywords": ["工作汇报", "风险"]       // must appear in reply / artifact / verification
  }
}
```

**Pass / fail rules** (pure functions in `scripts/eval/lib/verdict.mjs`):

- `mustBuild: true`: a task must exist, end as `done`, deliver the expected artifact type, and
  contain all keywords;
- `mustBuild: false`: **no** task may be created, and the answer must contain all keywords
  ("solve this" has to produce the right answer, not just chat);
- **Visual quality is not judged automatically**: the script only records artifact URLs and
  screenshot paths (`url` / `screenshots`) for a human to look at.

Regenerate the fixtures (small PNG / docx / xlsx, generated by plain Node, all fake data):

```bash
node scripts/eval/fixtures/gen-fixtures.mjs
```

---

## 4. Metrics

| Metric | Meaning | Source |
|---|---|---|
| Success rate | `completed` and `pass` runs / `completed` runs | Script verdict |
| Average duration | `started_at` → `finished_at` (or now if unfinished) | `GET /api/tasks/:id/metrics` |
| Average tool calls | **Tool calls** (not model turns) | Same endpoint (`toolCalls`) |
| Average tokens | `tokens_in + tokens_out` | Same endpoint |
| "Continue" rate | Whether the run needed an automatic "continue" | Script record |

`compare.mjs` prints **regressions first** (passed before, failing now), then one table per
metric (category × before / after / change, ✅ better, ⚠️ worse), then per-case changes, and
finally a reproduction command. **Categories with fewer than 3 samples are flagged
"small sample, indicative only"**.

Caliber notes:

- **Regressions are per case**: any pass before plus zero passes after is a regression.
  A 3/3 → 2/3 fluctuation is not.
- **The denominator is each file's own `completed` count** — one side running fewer cases is not
  "topped up" by the other.
- **Tool call counts are a lower bound**: they are counted from the Redis progress log, which
  keeps only the last 500 events (`LIMITS.progressLogMax`). Very long tasks under-count; the
  endpoint sets `truncated: true` when that happens.
- On environments without the metrics endpoint, tool calls and tokens render as `—` without
  affecting the other metrics.

---

## 5. What a full run costs

**These are estimates, not measurements** (derived from the per-task magnitudes recorded in
`docs/STRESS-PLAN.md`): `site` ≈ 150k tokens_in, `docx` ≈ 780k, `slides` ≈ 200k, chat answers
a few thousand.

| Item | 13 cases × 1 | 13 cases × 3 (for comparison) |
|---|---|---|
| tokens_in | ~0.9–1.5M | ~2.7–4.5M |
| tokens_out | ~30–60k | ~100–180k |
| Wall time (concurrency 2) | ~20–30 min | ~50–90 min |
| Submissions | 12 | 36 (at 6/min that is ≥ ~6 minutes) |

The per-user daily budget (`DAILY_TOKEN_BUDGET_PER_USER`, default 300M) and the global budget
(default 1B) are far above one run. The real cost is **model spend** and **time**, so:

- narrow the scope with `--cases` when a change only touches one category;
- `--repeat 1` is enough to spot breakage (the table will flag the small sample);
- use `--repeat 3` for a conclusion you intend to act on.

---

## 6. Rule: run the eval before shipping any tool or prompt change

**Any PR that changes a tool, the verification logic, or a system prompt under
`worker/src/agent/`, or the chat prompts in `api/src/chat-*.ts`, must run the eval before merge
and paste the `compare.mjs` output into the PR description.**

- The baseline is a run of the previous released version (or `main`) on the same environment;
- Regressions (the top section of the table) must be explained in the PR — or fixed and re-run;
- Docs-only and UI-only PRs do not need a run.

The reason is simple: prompt and tool changes very often fix one thing while breaking another —
tightening document turn limits to save tokens can cost a slide; removing one follow-up can
convince the "solve this" negative case to build a task. No single case shows that; a full
side-by-side run does.

---

## 7. Implementation notes

| File | Purpose |
|---|---|
| `scripts/eval/run.mjs` | Main flow: create conversation → send message (with attachments) → wait on SSE → follow-up → auto-continue → verdict → incremental write → cleanup |
| `scripts/eval/compare.mjs` | Compare two result files, print markdown |
| `scripts/eval/lib/client.mjs` | Public API client (hand-written SSE parser, cookie redaction, submit throttle) |
| `scripts/eval/lib/verdict.mjs` | **Pure functions**: pass/fail verdict, artifact type inference, keyword normalization |
| `scripts/eval/cases.json` | The case set |
| `scripts/eval/fixtures/` | Attachments + generator (`node scripts/eval/fixtures/gen-fixtures.mjs`) |
| `api/src/task-metrics.ts` | `GET /api/tasks/:id/metrics` (read-only, own tasks only) |

The script uses **the same public API as the web frontend** — no direct database access:

1. `POST /api/conversations` to create the conversation;
2. `POST /api/conversations/:id/messages` to send (no `taskType` → chat turn; a task exists only
   if the model calls `build`);
3. `GET /api/turns/:turnId/events` until `done`; a non-null `taskId` means a task was created;
4. then `GET /api/tasks/:id/events` until terminal, and read `GET /api/tasks/:id` + `/metrics`;
5. attachments go through `POST /api/uploads` (presigned PUT) and their `uploadId` is put in the
   message body.

Tests (run in CI and locally, no real environment needed):

```bash
npm run test:eval          # fake HTTP server + compare snapshot + pure functions
```

`scripts/eval/__tests__/fake-api.mjs` implements only those endpoints and covers create /
wait / follow-up / auto-continue / cleanup / `--resume` / 401 redaction.
