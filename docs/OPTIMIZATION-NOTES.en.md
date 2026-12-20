# Optimization Log: what broke, how I found it, how I fixed it, and what changed

**English** | [中文](OPTIMIZATION-NOTES.md)

> A running engineering log, one entry per optimization, oldest first.
> For the longer design reasoning see [CAPACITY-JOURNEY.md](CAPACITY-JOURNEY.md) (Chinese); for what each metric and dashboard panel means see [OBSERVABILITY.md](OBSERVABILITY.md) (Chinese).
>
> Every entry has the same parts: **Symptom → Investigation → Root cause → Fix → Results (before / after) → Lessons learned**.
> All numbers were measured, and each entry says how. Anything not yet measured is marked "not measured" rather than estimated.

## Context: the machine and its baseline

- A single-node k3s cluster: **2 vCPU / 3.9 GiB RAM**.
- With no tasks running, about **1.9 GiB** is already taken:
  - k3s itself, ~640 MiB
  - containerd
  - fcloud's always-on services, ~480 MiB
  - monitoring, ~170–250 MiB
- That leaves **roughly 2 GiB for task sandboxes**. Every optimization below is about running more concurrent AI-agent tasks in those 2 GiB without adding hardware.

---

## 1. Flying blind → add monitoring first (v3.1.0)

**Symptom**
- There was no way to tell when memory got tight or which component was using it. All I had was ad-hoc `kubectl top`, with no history, so changes couldn't be compared before and after.

**Fix**
- Deployed a lightweight monitoring stack (~170 MB in total):
  - node-exporter for host metrics
  - kube-state-metrics for Kubernetes object state
  - VictoriaMetrics for time-series storage; it uses less memory than Prometheus
  - Grafana for dashboards
- Metrics are scraped every 15 s.
- Dashboards have three sections: host, fcloud services, and task sandboxes.

**Lessons learned**
- **Observability first**: you can't optimize what you can't measure. Every before/after number in this log depends on it.
- A 15 s scrape costs about 0.025 CPU cores, which is negligible.
- How fcloud's services get identified: the Linux kernel's cgroups account usage per container → the kubelet tags it with Kubernetes namespace/pod labels → the dashboard groups by those labels. The grouping comes from **Kubernetes labels**; nothing is hard-coded on the host.

---

## 2. The dashboard was wrong (v3.1.0 follow-up)

**Symptom**
- The quota gauge showed the wrong value.
- "Memory per service" split a single service into several lines whenever its pods were replaced.
- The restarts/OOM panels were a wall of zeros, which hid the one series that mattered.

**Root cause**
- The quota query read a single series instead of summing used against hard limits across all of them.
- Grouping was by pod name, which carries a random suffix, so every new pod became a new line.

**Fix**
- Quota is now `sum(used) / sum(hard)`.
- `label_replace` strips the pod suffix, then the query aggregates by service name.
- Restart/OOM panels show only non-zero series; when there are none they say "No restarts ✓".

**Lessons learned**
- Dashboard queries (PromQL) are code, and code has bugs.
- A wall of zeros is noise. A good dashboard **surfaces anomalies only**.

---

## 3. 23 GB of disk used by stale container images (ops)

**Symptom**
- Disk usage had reached 23 GB.

**Root cause**
- Every release pulled a new image (the sandbox image alone is ~2.4 GB), and old images were never removed from the node.

**Fix**
- Ran `k3s crictl rmi --prune` once, by hand.

**Results**
- Disk usage: **23 GB → 14 GB (29%)**.

**Lessons learned**
- On container hosts the disk is usually filled by the **image cache**, not by application data.
- TODO: make kubelet image garbage collection effective, or prune on a schedule.

---

## 4. Sandboxes had no human-readable type (v3.1.1)

**Symptom**
- The dashboard showed sandboxes only as `sbx-01m9…`. There was no way to tell a website task from a slide deck or a video, so a memory curve couldn't be tied to a task type.

**Fix**
- Each sandbox pod now gets an `fcloud.type=<task type>` label.
- kube-state-metrics doesn't export pod labels by default, so they are allow-listed with `--metric-labels-allowlist=pods=[fcloud.type,…]`.
- The dashboard joins the label onto the memory series with `group_left`; the legend reads "Video · 01m9nabq".

**Lessons learned**
- `* on (…) group_left (label)` attaches labels from one metric to another. It's a standard PromQL join pattern.

---

## 5. Per-second memory profiling: where do the peaks come from?

**Question**
- I wanted to raise concurrency without adding hardware ("peak shaving"). That first needed the memory shape of each task type.
- A 15 s scrape is too coarse: short spikes fall between samples.

**Investigation**
- A read-only sampler pod read every sandbox's cgroup **once per second**:
  - `anon` from `memory.stat`: memory the program is actually using
  - `memory.current`: the total, including page cache
- I ran 5 real tasks one after another: 2 websites, 1 slide deck, 1 Word document and 1 video.
- I then overlaid the start and end of each heavy step, recorded in the `task_ops` table, on the curves.

**Results (anonymous memory, i.e. what the program really uses)**

| Task | While waiting for the LLM | Peak | Peak happens during | Share of time in heavy steps |
|---|---|---|---|---|
| Website | ≈ 0 | 190 MiB | headless-browser check, ~20 s | 5–7% |
| Slides | ≈ 0 | 139 MiB | build / check | 18% |
| Word doc | ≈ 0 | 140 MiB | conversion to PDF | 20% |
| Video | ≈ 0 | **1131 MiB** | the agent running `remotion still` frame by frame | 58% |

- All sandboxes together peaked at 2358 MiB. Memory pressure (PSI) peaked at 0.59%.

**Conclusions**
1. **A sandbox waiting for the LLM uses almost no memory**, and that's where most of a task's time goes.
2. **Peaks occur only in a few "heavy" steps**, and each kind of step has a fairly predictable peak.
3. So it makes more sense to limit how many sandboxes are doing heavy work at once than to limit how many sandboxes exist. This is the basis for peak shaving (entry 7).
4. The video peak came from the agent's own preview screenshots, not from rendering. That was the first thing to fix (entry 6).

**Pitfall**
- At first I thought the sampler was running every 33 s. In fact my script printed every 30th line; sampling had always been once per second. **Check the measurement method before trusting the data.**

---

## 6. Slimming down video preview frames (v3.1.2 → v3.1.3)

**Symptom**
- Video tasks peaked at 1131 MiB, close to the sandbox's 1536 MiB limit; counting page cache, they hit the limit.

**Root cause**
- To look at one frame, the agent ran `npx remotion still` through its exec tool.
- **Every frame** meant: re-bundling the whole project with webpack → launching Chromium → taking the screenshot → exiting.
- On the memory curve this was a row of 1.1 GiB spikes, and a single task did it in two rounds.

**Fix**
- A new tool, `preview_frames`, bundles the project once, launches the browser once, and captures up to 6 frames in that one browser session (`renderStill` with `puppeteerInstance`).
- Frames are half-size JPEGs, and it uses the same resource limits as rendering: at most 2 CPUs, `MALLOC_ARENA_MAX=2` and `max-old-space-size`.
- The exec tool now blocks `remotion still` and points the agent to the new tool.

**Results**

A/B test: same project, 5 frames, same sandbox image in production.

| | Old: one `still` per frame | New: `preview_frames` |
|---|---|---|
| Peak (anon) | 1078 MiB | **456 MiB** |
| Peak (incl. cache) | 1520 MiB | 571 MiB |
| Time | 111 s | **47 s** |

Real production task: same prompt, before and after.

| | Before | After (v3.1.3) |
|---|---|---|
| Peak (anon) | 1131 MiB | **712 MiB (−37%)** |
| Peak (incl. cache) | 1536 MiB (at the limit) | 841 MiB (−45%) |
| Peak during the preview step | 1131 MiB | 642 MiB |
| Total task time | 10.5 min | **6.4 min (−39%)** |

![Per-second memory of the video task, before and after (chart labels in Chinese)](assets/optimization/06-video-before-after.png)

**Pitfall: a production incident in v3.1.2**
- After v3.1.2 shipped, every `preview_frames` call failed within 0.3 s.
- Cause: to reuse the first lines of the render command, I **split the command on newlines** and took the first three lines. One of those "lines" was a multi-line awk program, so the split broke its quoting and bash hit a syntax error.
- Two checks should have caught it:
  - The unit tests only asserted that certain fragments appeared in the command; nothing checked that a shell could parse it.
  - The A/B benchmark ran a **command I had written by hand**, not the one the tool actually generated.
- Fix:
  - Extracted a shared `remotionPrelude()` that both commands use as a whole.
  - Added a `bash -n` syntax test, and confirmed it fails on the old code.
  - Re-ran the benchmark using the exact script and command the tool generates.

**Lessons learned**
- **Test the real artifact, not the one you think you're producing.**
- Any code that generates shell commands should at least be checked with `bash -n`.
- Always verify with a real task after a deploy. This bug showed up in `task_ops` as `ok=0` with a ~300 ms duration.

---

## 7. Peak shaving, step 1: a heavy-work token gate weighted by memory (v3.2.0)

**Problem**
- The sandbox quota is 6 pods and 3 GiB of memory limits. Entry 5 shows that most of the time sandboxes use almost nothing, so limiting by pod count wastes concurrency.
- Simply allowing more pods, though, risks OOM when several heavy steps happen at the same time.

**Approach**
- A Redis-backed **weighted semaphore**: the "heavy-work token" gate.
- A sandbox takes tokens only while it does heavy work. Tokens are sized by memory: 1 token ≈ 256 MiB, 6 tokens ≈ 1.5 GiB in total.

| Heavy step | Measured peak | Tokens |
|---|---|---|
| Headless-browser screenshot check | ≈ 190 MiB | 1 |
| Document → PDF check | ≈ 140 MiB | 1 |
| Install / build / LibreOffice / ffmpeg (via exec) | 80–140 MiB | 1 |
| Preview frames (`preview_frames`) | ≈ 640 MiB | 3 |
| Video render | ≈ 700 MiB | 3 |

- Because of entry 6, a video now needs 3 tokens instead of 4. The 1.5 GiB pool therefore fits "1 video + 3 screenshot checks" at once, where it used to fit only "1 video + 2".

**Fix**
- The token framework already existed (leases + heartbeats + FIFO + reservation, see DESIGN §14) but was switched off and covered only 3 kinds of step. This release:
  - turns it on with the weights in the table above;
  - **classifies heavy commands before they run** (`classifyHeavyExec`): `npm install`, `build`, `soffice`, `ffmpeg` and similar commands run through exec take a token first. Commands it doesn't recognise skip the gate; I chose false negatives over making `ls` wait in a queue;
  - adds `gateKind` to `withOp`, so the token category can differ from the kind written to `task_ops`;
  - waits at most 120 s for a token, then degrades and runs anyway, so **a task never gets stuck**.
- The pod quota is **unchanged** (still 6) in this step. The point is to confirm the gate itself behaves correctly first.

**Results** (6 tasks submitted at once: 1 video, 3 websites, 1 slide deck, 1 Word doc; quota still 3 GiB / 6 pods)

| Metric | Result |
|---|---|
| Tasks | 6/6 succeeded |
| OOM kills | 0 |
| Max memory pressure (PSI) | 0.61% |
| Token wait | 14 heavy steps, longest wait **5 ms**, no fallbacks |
| **Actual memory used by all sandboxes together, peak** | **962 MiB** |
| Quota reserved from per-sandbox limits | **3072 MiB, full** |
| Time the slide deck / Word doc waited for a sandbox slot | **4.2 min / 5.8 min** |

![6 concurrent tasks: quota full, actual usage only 962 MiB (chart labels in Chinese)](assets/optimization/07-concurrent-6.png)

- Conclusion: **concurrency wasn't limited by memory but by how the quota counts it.** The quota reserves each sandbox's limit (1.5 GiB for the video + 3 × 512 MiB for websites = 3 GiB), while actual usage peaked at 962 MiB. About two thirds of the reservation sat idle.
- No heavy step ever waited for a token, so at this level of concurrency heavy work isn't the bottleneck.

**Pitfall: the first load test never actually applied load**
- I submitted 6 tasks, but the dashboard showed only 1 running sandbox.
- Cause: the API caps how many tasks one user can have in progress (2 by default), so 4 of the submissions were rejected with `TOO_MANY_RUNNING`. The script only recorded successful task IDs, so the failures were silently dropped.
- Fix:
  - Temporarily raise `max_running` for the load-test account, restored automatically by a `trap` afterwards, even on error.
  - The script now logs the reason for every failed submission.
- **Lesson learned**: a load test has to verify it is really generating the load. Check the actual concurrency before reading any results.

---

## 8. Peak shaving, step 3: lower requests, raise the quota (v3.3.0)

**Problem**
- From entry 7: the quota reserved its full 3 GiB from per-sandbox limits while actual usage peaked at 962 MiB, yet tasks still queued for 4–6 minutes.

**Root cause**
- A Kubernetes ResourceQuota **accounts for the requests and limits each pod declares**, not for what it actually uses.
- Each sandbox declared a 256 MiB request and a 512 MiB limit (1536 MiB for video rendering), so a handful of sandboxes used up the whole quota.

**Fix**
- Sandbox memory request **256 MiB → 64 MiB**. The request should reflect typical usage, which is close to zero while waiting for the LLM.
- Quota:
  - pods 6 → **10**
  - limits.memory 3072 MiB → **6144 MiB**
  - limits.cpu 3 → **6 cores**
  - requests.memory 3072 MiB → 1024 MiB
- `WORKER_PREFETCH` 6 → 10, so the number of tasks the worker takes matches the number of sandbox slots.
- **Per-sandbox limits are unchanged**, so a runaway sandbox is still capped by its own limit.
- Why overcommit is safe here (6 GiB of limits against roughly 2 GiB the node can give sandboxes):
  - peaks happen only during heavy steps, and the token gate already caps those at about 1.5 GiB at a time;
  - under real node memory pressure, pods with low requests (Burstable QoS) are evicted first, instead of the whole node going down.

**Results** (after deploying v3.3.0: rounds of 6, 8 and 10 tasks submitted at once; each round has 1 video and the rest are websites, slide decks and Word docs)

| | v3.2.0: 6 | v3.3.0: 6 | v3.3.0: 8 | v3.3.0: 10 |
|---|---|---|---|---|
| Succeeded | 6/6 | 6/6 | 8/8 | 9/9 (1 submission failed, see below) |
| Max running at once | 4 | **6** | 7 | **7** ← capped |
| Longest wait for a sandbox slot | 5.8 min | **0** | **0** | 6.2 min |
| Actual sandbox memory, combined peak | 962 MiB | 882 MiB | 1179 MiB | 1152 MiB |
| Max memory pressure (PSI) | 0.61% | 0.19% | 0.48% | 0.50% |
| p95 token wait | — | 2 ms | 4 ms | 3 ms |
| OOM kills / fallbacks | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Swap | — | flat | +5 MB | +7 MB |

![v3.3.0 rounds of 6 / 8 / 10 concurrent tasks (chart labels in Chinese)](assets/optimization/08-rounds-6-8-10.png)

- 6 tasks: **queueing dropped from 4–6 minutes to zero**, and all 6 started at once. Memory, PSI and OOM all stayed within the acceptance criteria.
- Task duration is dominated by LLM response time and varies a lot from run to run (the same kind of website task took anywhere from 4 to 14 minutes). There was no visible slowdown from the higher concurrency.
- 8 and 10 tasks: concurrency **topped out at 7 both times**, and in the 10-task round the slide deck and Word doc queued for 6 minutes again. See the pitfall below.

**Pitfall: the quota was raised, but concurrency capped at 7 because the node's CPU requests were full**
- Symptom: the quota allowed 10 pods / 6 GiB and the worker logged no quota errors, yet at most 7 sandboxes ran at once.
- Investigation: `kubectl describe node` showed that **with no sandboxes running, pods already requested 1281m of CPU** out of the node's 2 cores (2000m), leaving 719m. At 100m per sandbox, only **7 more** fit (1281 + 700 = 1981). The 8th was Unschedulable and had to wait, which matches the data exactly.
- Actual usage told the same story: rabbitmq requests 300m but uses 5m, mysql requests 250m and uses 13m, api requests 200m and uses 2m. **Requests far exceeded real usage**, the same problem as with memory in this entry, just for CPU.
- Fix (v3.3.1): sandbox CPU request **100m → 50m**. 10 × 50m = 500m, about 1781m in total, so all 10 fit. Requests for the always-on services are unchanged, so that when CPU really is tight, the api and mysql win.
- **Requests vs limits** (easy to mix up, and a common interview question):

  | | request (reservation / guaranteed minimum) | limit (ceiling) |
  |---|---|---|
  | Meaning | "I need at least this much" | "I may use at most this much" |
  | At scheduling time | **Decides whether the pod fits on a node**; once the requests of all pods exceed the node's allocatable resources, new pods can't be scheduled | Not considered |
  | At runtime | Under contention, CPU is shared in proportion to requests | When exceeded: **CPU is throttled, memory is OOM-killed** |
  | Cost of getting it wrong | Too high: the node fills up "on paper" even when nothing is actually used | Too low: CPU slows down, or the container gets killed |

- **Lesson learned**: Kubernetes keeps **two ledgers**: the namespace ResourceQuota and the node's allocatable resources. Raising the quota means checking the node too, because concurrency is always limited by **the tighter of the two**.

**Pitfall: a failed submission with no traceable cause**
- In the 10-task round one slide-deck submission failed, and the load-test CLI only said "load-test CLI failed", swallowing the real cause.
- Fix (v3.3.1): on unknown errors the CLI now reports the error type and code (e.g. `ER_LOCK_DEADLOCK`). It deliberately omits the full message, because connection errors can contain connection strings.
- **Lesson learned**: error handling should never stop at "it failed". At minimum, leave an error code someone can search for.

**Re-test at 10 concurrent after v3.3.1** (same set of 10 tasks)

| | v3.3.0 (CPU request 100m) | v3.3.1 (50m) |
|---|---|---|
| Succeeded | 9/9 (1 submission failed) | **10/10** |
| Max running at once | 7 | **10** |
| Longest wait for a sandbox slot | 6.2 min | **1.7 min** (only 2 slide decks waited, 37 s and 101 s; all others 0) |
| Actual sandbox memory, combined peak | 1152 MiB | 1278 MiB |
| Max memory pressure (PSI) | 0.50% | 0.61% |
| p95 token wait | 3 ms | 3 ms |
| OOM kills / fallbacks | 0 / 0 | 0 / 0 |
| Swap | +7 MB | +3 MB |
| All tasks finished | 13.1 min | 12.4 min |

![10 concurrent tasks: CPU request 100m → 50m (chart labels in Chinese)](assets/optimization/08-r10-cpu-request.png)

- **Every acceptance criterion is met**: no OOM kills, PSI below 1%, swap essentially flat, p95 token wait of 3 ms.
- The two slide decks that waited briefly aren't explained yet: the worker logged neither a quota error nor a scheduling failure. Recorded as an open observation.
- **Peak shaving, all three steps combined**: on the same 2-core / 4 GB machine, concurrent tasks went from **4 to 10 (2.5×)**. The longest queue wait dropped from 5.8 minutes to 0–1.7 minutes, memory pressure stayed below 1% throughout, and there were no OOM kills.

**Pitfall: my CI-wait script hung for a long time**
- The wait loop was `until s=$(gh pr checks …) && …`. But `gh pr checks` exits non-zero as soon as any check fails, so the loop read a failure as "not finished yet" and waited forever, with no error and no progress.
- Fix: read the status field from `gh pr view --json statusCheckRollup` or `gh run view --json status`, **exit once the status is completed**, then check success or failure separately.
- The failure itself was a flaky, timing-based search-timeout test unrelated to the change. It passed 3 times in a row locally and passed again when CI re-ran it.
- **Lesson learned**: a wait loop must tell "finished" apart from "succeeded". If failure counts as "not done yet", the loop waits forever.

**Lessons learned**
- **A request is the "typical usage" used for scheduling and quota accounting; a limit is the most a container may use.** Setting the request to the peak reserves capacity for peaks that almost never happen at the same time.
- Overcommit is only safe when something else controls the peaks (here, the token gate). Raising the quota without one is a gamble.

---

## 9. Pushing to 14 / 20 concurrent: the bottleneck moves from the server to the model API (v3.4.0 → v3.5.0)

**What I did**
- v3.4.0: sandbox CPU/memory requests can be overridden with environment variables, so capacity experiments no longer need a release.
- Experiment: **temporarily** allowed 20 sandboxes with a 25m CPU request each, then ran a round of 14 and a round of 20 tasks. Tasks were submitted one every 5 s; a watchdog would stop submissions if available memory fell below 250 MB or PSI rose above 20%; the repo configuration was restored automatically at the end.
- This time I also recorded **disk usage** (each sandbox's ephemeral storage and the node's free disk) and **model API errors**.

**Symptom**

| | 14 tasks | 20 tasks |
|---|---|---|
| Succeeded | 9 | 11 |
| **Failed: rejected by the model API** | **5** | **9** |
| OOM kills / fallbacks | 0 / 0 | 0 / 0 |
| Lowest available node memory | 836 MB | 1024 MB |
| Max memory pressure (PSI) | 0.77% | 0.48% |
| Disk used by all sandboxes | 96 MB | 95 MB |

- Every failed task died on its **first model call** (zero tokens used), with `HTTP 400 tier_limit_exceeded: Plan concurrency limit exceeded (10)`.
- **The model plan allows at most 10 requests in flight.** When more than 10 tasks called the model at once, the extra calls were rejected; the worker retried twice and then failed the whole task.
- The server itself still had headroom: no OOM kills, memory pressure below 1%, and under 100 MB of disk (I had worried each sandbox might write 2–4 GB; in practice it was nowhere near that).

**Pitfall: I counted only 429s and missed the 400s**
- I assumed rate limiting would come back as HTTP 429, the usual convention, so my script only counted 429s and found zero. This gateway actually returns **400 with `tier_limit_exceeded`**.
- On top of that, on a 400 the client immediately re-sent the request without `stream_options` (a compatibility fallback for gateways that reject that field), so every rejection **hit the limit again right away**.
- **Lesson learned**: detect rate limiting from the error code **and** the response body, not the status code alone. When counting errors, list every non-2xx response verbatim first, then classify.

**Latent production risk**
- Since v3.3.1 the sandbox cap has been 10, exactly the plan's limit. Chat messages call the same API, so with 10 tasks running, one more chat message could get a task or that message rejected.

**Fix (v3.5.0: a model-call queue)**
- **A global slot pool** backed by a Redis ZSET (member = request ID, score = lease expiry). The api (chat) and the worker (tasks) share one pool of 10 slots, matching the plan's limit.
- **A slot is held only for the seconds a model call takes**: taken just before the call and returned as soon as it completes. Running tools holds no slot, so a dozen or more tasks can take turns on the 10 slots.
- **Two lanes**: chat (interactive) may use all 10 slots; tasks may use at most 9. **One slot is reserved for chat**, so a user's message never waits behind tasks, however many there are.
- **It never deadlocks**:
  - Leases and heartbeats: if a process crashes, its slot expires and is reclaimed.
  - On a Redis error, or after waiting too long (10 minutes for tasks, 30 s for chat), the call falls back to going straight through.
- **If the plan still rejects a call** (for example because another program shares the same plan): give the slot back, back off for 2 s, 4 s, … up to 15 s, and queue again, instead of failing the whole task. The client also no longer immediately re-sends without `stream_options`.
- **Visible to users**: if a call waits more than 2 s, the task's progress shows "waiting for the model…"; otherwise nothing changes.
- **Observable**: each model call logs `llm_call lane=… wait_ms=… call_ms=…`. That shows how much of a task's time is spent calling the model, which in turn decides how many sandboxes are worth running.

**Results**
With the model-call queue on, I re-ran the same 14- and 20-task experiment:

| | 14 tasks | 20 tasks |
|---|---|---|
| **Succeeded (without the queue)** | **14/14** (9/14) | **20/20** (11/20) |
| Rejected by the model / fallbacks | 0 / 0 | 0 / 0 |
| Queue wait per model call: median / p95 / max | 0 s / 26 s / 103 s | 1 s / 70 s / 208 s |
| Queueing as a share of website-task time | 6% | 29% |
| Median website-task duration (without the queue) | 535 s (491 s) | 635 s (635 s) |
| Max memory pressure (PSI) | 1.2% | **17%** |
| Lowest available node memory | 950 MB | 736 MB |
| Peak disk used by all sandboxes | — | 232 MB |

- **Zero failures**: requests over the limit used to be rejected and failed the task; now they queue and go out when a slot frees up.
- **New data: where task time actually goes.** Summing the per-call `llm_call` logs:
  - Website, slides and Word tasks spend about **90%** of their time waiting on the model (queueing plus the model thinking and replying); tool execution is only about 10%.
  - Video tasks spend about 38% on the model; most of their time is rendering.
- So **the bottleneck is the model plan's 10 concurrent requests**. With 20 sandboxes every task still finishes, but each spends about 30% of its time queueing, and memory pressure gets close to the watchdog's 20% threshold.

**Final decision (v3.5.1)**
- Sandbox cap 10 → **14**, with WORKER_PREFETCH raised to match. Queueing is negligible and memory has plenty of headroom.
- Per-sandbox CPU request 50m → **25m**. At 14 × 50m the node's CPU would be booked at about 1981m of 2000m, and the next deploy's api rolling update (a new 200m pod) couldn't be scheduled. That's **the easy-to-forget item when scaling: headroom for rolling updates**.
- Slots reserved for chat 1 → **2** (tasks get at most 8). Fourteen tasks fill every task slot, so with only one reserved, a second person chatting at the same time would have to queue.
- Chat's maximum queue wait 30 s → 5 minutes. Previously, after 30 s chat bypassed the queue and called the model directly, which would most likely hit the limit and error out. Now it keeps queueing and the chat shows "Model busy, queueing…".
- When a heavy job waits more than 2 s for a token, the task's progress now shows "waiting for a heavy-job slot…". Before, the wait only went to the logs, so users couldn't see it.

**Lessons learned**
- When you scale, the bottleneck **moves**: first the quota accounting, then the node's CPU requests, then an **external dependency** (the model plan). Adding servers can't lift an external limit; the only options are **queueing**, **rate limiting**, or **upgrading the plan**.
- For an external resource with a concurrency cap, **client-side throttling** is more reliable than getting rejected and retrying.
- When several processes share one resource (here the api and the worker), the limiter needs **shared state** (here Redis); separate per-process counters aren't enough.

---

## 10. Letting the model read uploaded files (v3.7.0 → v3.7.1)

**Symptom**
- When a user uploaded a PDF or Word file in chat, the model only got the filename. It replied that it couldn't see the content, or asked the user to describe it.
- Tasks (building a site, writing a document) never saw attachments at all. "Build a site from the menu I uploaded" left the agent to make things up.

**Investigation**
- Uploading already worked: the browser uploads directly to object storage with a presigned URL, and a MySQL `uploads` table holds the metadata.
- On the chat side (`chat-attachments.ts`), only **images** were signed and passed to the model as `image_url`. Every other type got a one-line note saying its content wasn't provided.
- The worker never queried the `uploads` table, so the files were never in the sandbox.

**Root cause**
The upload pipeline stopped at storage and never handed files to the model. Chat had no document-to-text step, and tasks had no step that copied files into the sandbox.

**Fix**
- **Chat**: a new `api/src/file-text.ts` converts documents to text in the api and sends that text with the user's message.
  - txt / md / csv / json are decoded as UTF-8, falling back to GB18030, which is common for files saved in Windows Notepad.
  - docx / xlsx / pptx are XML files inside a zip. A ~50-line zip reader built on `node:zlib` handles them, with no third-party dependency.
  - PDFs go through unpdf (a dependency-free build of pdf.js). Zip archives are listed by filename only.
- **Resource limits** (the api container has 256 Mi):
  - A HEAD request gets the real object size first, and anything over 10 MB isn't downloaded.
  - Parsing is serialised (one file at a time), PDFs are capped at 60 pages, and zip entries are capped at 30 MB uncompressed to guard against zip bombs.
  - Each file contributes at most 15,000 characters and a turn at most 30,000. The model is told when it only sees the beginning.
- **Follow-ups**: documents from earlier messages are included too (up to 4). Parsed text is cached in Redis by uploadId for 7 days; uploads are immutable, so there's no need to download and parse them again every turn.
- **Tasks**: the worker looks up the conversation's attachments and writes them to `/workspace/.fcloud/uploads/` in the sandbox (up to 20 files / 150 MB), then appends their paths and how to open them to the task brief.
  - Because they live under `.fcloud/`, they are never published as output.
  - `.fcloud/uploads` is excluded from the source archive and re-staged each round, so large files don't bloat it.
- **Prompt injection**: both the chat model and the agent are told explicitly that file content is data, not instructions.
- **v3.7.1**: in the production test, the agent followed the hint and converted the Word file with `soffice --convert-to txt:Text`, and every Chinese character came out as `????`. The sandbox has no locale set, so LibreOffice wrote ASCII. The hint now uses `txt:Text (encoded):UTF8`, and the CSV filter includes `76` (UTF-8).

**Results** (production test, single conversation)

| | Before | After |
|---|---|---|
| Chat answering 4 facts that exist only in the files (price, passphrase, opening hours, code word) | Couldn't read them | 4/4 correct |
| Follow-up still sees earlier uploads | No | Yes (log shows `documents: 2`) |
| Task builds a site from the files | No access | All content taken from the files; FinalCheck 9/9 passed |
| Attachments published with the site | — | No (`.fcloud/uploads/…` returns 404) |
| api memory after parsing | 43 Mi | 50 Mi |
| soffice converting a Chinese Word file in the sandbox | `????` | Correct (v3.7.1) |

**Lessons learned**
- A feature that exists isn't necessarily wired end to end. Upload, storage and metadata were all in place; only the final hand-off to the model was missing, and to users that looked like "can't upload files". When debugging, follow the data all the way to where it's consumed.
- Handling user files in a small-memory process: **check the real size before downloading** (a client-declared size can't be trusted), **serialise** the work, **cap decompressed size**, and **truncate output and say so**.
- Skip the dependency when the standard library is enough: Office files are just zip plus XML, which takes about 50 lines. PDF is complex enough to justify a mature library.
- Test the commands you put in prompts. "Convert with LibreOffice" looked fine, but in a container without a locale it silently lost every Chinese character.

---

## 11. Sending PDFs to the model directly, and matching the queue to the gateway's real behaviour (v3.9.0 → v3.9.1)

**Symptom**
- Since v3.7.0 the chat model could read uploaded files, but only as extracted text. Charts and layout in a PDF were invisible, and scanned PDFs, which have no text layer, were simply unreadable.
- The v3.5.0 queue kept in-flight model requests at or below the plan's limit of 10, yet under sustained load the gateway still rejected a large share of them with `tier_limit_exceeded`.

**Investigation** (all requests sent straight to the gateway from inside the api container)
- Capabilities: images work as base64 and as URLs. A `{type:'file', file:{file_data:'data:application/pdf;base64,…'}}` part also works, including scanned PDFs: the gateway renders each page as an image, at roughly 1,000 tokens per page. A docx file part and a PDF passed by URL (three variants) all returned 400. A 50-page PDF (49k tokens) was accepted; 150 pages was rejected.
- Accuracy: reading text from page images is lossy. "KIWI" in the test PDF came back as "KWI".
- Concurrency: a burst of 12 had 2 rejected and a burst of 16 had 6 rejected, so the limit really is 10. Under **sustained** load, though, 6, 7 and 8 workers all plateaued at about 100 successes per 40 seconds, with everything else rejected. Forty requests sent one at a time all succeeded.

**Root cause**
- PDFs: we only ever sent the text. The gateway supported PDF file parts; we just never used them.
- Concurrency: the gateway keeps a slot occupied for about 2 seconds **after** a request finishes. Our gate returned its slot the moment a call ended, so the next request went out immediately and hit a slot the gateway hadn't freed yet. The gate saw at most 10 in flight; the gateway saw more.

**Fix**
- **Send both representations of a PDF.** For PDFs in the current message (up to 60 pages and 15 MB), the original file goes to the model as a file part alongside the extracted text. The text guarantees exact wording, and the file covers charts, layout and scanned pages. The prompt states that the extracted text is authoritative for exact wording. A scan with an empty text layer is no longer reported as unreadable: the file is sent and the model is told to read it.
  - PDFs from earlier messages are still sent as cached text only, so each turn doesn't carry tens of thousands of extra tokens.
  - If the gateway rejects the request (a 400 that isn't a concurrency limit), the file parts are dropped and the turn is retried once with text only, so the turn still succeeds.
  - The base64 payload is never logged or stored; logs only record `pdfFiles: N`.
- **Delayed slot release** (`releaseHoldMs` in `llm-gate.ts`): when a call ends, the lease is no longer removed with `ZREM`. Its expiry is moved to now + 2.5 s (`ZADD XX`), and the next acquire's `ZREMRANGEBYSCORE` clears it. It's one Lua script, shared by the api and the worker.
  - v3.9.0 also lowered the total to 9 as a precaution; v3.9.1 restored 10 after measurement.

**Results**

PDF (production test: an image-only "scanned" PDF with a bar chart and figures, uploaded through the browser):

| | Before | After |
|---|---|---|
| Scanned PDF | Unreadable | Correctly identified the highest value (apples, 42 t, red bar), the lowest (cherries, 8 t) and the rest |
| Logs | — | `pdfFiles: 1`, no fallback triggered |

Queue (8 workers, sustained for 40 s, streaming calls through the real gate; "rejected" counts gateway `tier_limit_exceeded` responses):

| Setting | Succeeded | Rejected |
|---|---|---|
| Old: 10 slots, released immediately | 101 | 304 |
| 10 slots, 2.0 s hold | 101 | 17 |
| 9 slots, 2.0 s hold | 94 | 7 |
| 9 slots, 2.5 s hold (v3.9.0) | 89 | 0 |
| **10 slots, 2.5 s hold (v3.9.1)** | **97** | **0** |

Throughput is essentially unchanged, since the gateway only admits about 100 requests per 40 s anyway, but rejections fell from 304 to 0. Tasks no longer back off repeatedly, the logs are quiet, and queueing turns into a predictable 1–2 s wait.

**Lessons learned**
- Probe capabilities before designing around assumed limits. I assumed files had to be converted to text; a few minutes of probing showed the gateway accepts PDFs directly, which made an OCR pipeline unnecessary.
- Two representations can complement each other. Extracted text is exact and page images carry the visual information. Use both, and tell the model which one to trust for what.
- An external "concurrency limit" may not count the way you expect. A client-side limiter has to match the server's actual accounting (here, a release delay after completion), or the limiter itself produces the overruns.
- Sweep parameters rather than tweaking one. Lowering the slot count alone (9) wasn't the fix, and a 2.0 s hold wasn't enough; comparing the combinations found 10 slots with a 2.5 s hold.

---

## 12. Letting the task agent see images, and adding a visual check to FinalCheck (v3.10.0)

**Symptom**
- Since v3.7 the chat model could see images, but the agent that actually writes the code could not. Uploaded reference images and sketches could only be copied and referenced as files, with no idea what they showed, and video preview frames were reported by file size only.
- FinalCheck's website verification was entirely programmatic: console errors, failed resource loads, horizontal overflow and broken links. Screenshots were only for humans, so it couldn't catch text the same colour as its background, a button hidden behind an image, or cards crushed together on mobile.

**Investigation**
- The agent's message type only allowed plain text, and tool results were JSON strings. Images never reached a model request.
- Gateway probe: in the middle of a tool-calling exchange, the model understood an image either inside the tool message or in a user message after all the tool messages. A 64×64 test image (red left, blue right) was described correctly both ways.

**Root cause**
The model had vision all along; the worker pipeline simply never gave it any images.

**Fix**
- Message types: user messages accept `image_url` parts. Tool results can carry `images`, and once every tool message for the round is in place, the agent loop appends one user message with the images. Tool calls must be immediately followed by their tool results, so nothing can go in between; this is also the most widely compatible layout.
- New `view_image` tool: the sandbox's ffmpeg scales images to at most 1280 px wide as JPEG (about 1,000 tokens each). If ffmpeg fails, originals under 3 MB are sent as-is. Only `/workspace`, the preview-frame directory and the verification-screenshot directory are allowed.
- `preview_frames` now attaches the frames as images.
- **Keeping cost in check**: when a new set of images arrives, earlier ones are replaced with a short placeholder ("view it again if needed"), with at most 6 per round. Summary requests during context compaction carry no images, and images stay in memory only, never in the database.
- **Visual check** (`verify/visual.ts`): after a website task is verified, the desktop and mobile screenshots go to the model, which reports **serious** problems only (unreadable text, overlap, a broken mobile layout, an essentially empty page, broken images, leftover placeholders, content that doesn't match the request). Taste doesn't count, and when in doubt it reports nothing.
  - Failure → a fix round, with a hint to open the screenshots with `view_image`.
  - Only visual issues left unfixed → the task still completes and the check shows as failed. The model's subjective judgement never fails a task on its own.
  - Model error or non-JSON output → the visual check is skipped and the task is unaffected.

**Results** (production test: a new conversation, a hand-drawn layout sketch uploaded, "build a one-page site from this sketch")

| | Before | After |
|---|---|---|
| Agent can see the sketch | No (filename only) | Called `view_image` on the sketch as its first step |
| Chat model's brief disagrees with the sketch | Agent follows the brief | Agent noticed the brief had the nav order wrong and followed the sketch |
| Result | — | Brand, heading, button, the three cards' text, colour blocks and distances, and the footer all match the sketch |
| FinalCheck | 9 programmatic checks | 10: a new visual check (passed, 0 serious and 3 minor issues) |
| Total task time | — | 1 min 27 s |

**Lessons learned**
- "Can the model see images?" and "does the system give it images?" are different questions. The capability was there; the pipeline wasn't.
- Multimodal messages still have to respect the protocol's ordering rules: tool calls and their results stay adjacent, and images go after the group.
- When a model acts as a reviewer, tighten the bar: report only what would make a user think the page is broken, and never let it fail a task on its own. Otherwise subjective opinions cause endless rework.
- Images are expensive (about 1,000 tokens each). Scaling them down, keeping only the latest set and leaving them out of summaries keeps the cost under control.

---

## 13. Keeping vision light: look once, at verification time (v3.10.1 → v3.10.3)

**Symptom**
- After v3.10.0 shipped, I re-ran the 14 real tasks from the earlier 04:50 run (9 websites, 2 decks, 2 Word documents, 1 video, same temporary quota). Success dropped from 14/14 to 12/14, the batch went from 13 to 20 minutes, the median website task went from 536 s to 836 s, and model calls rose from 238 to 296.
- None of the 14 tasks had uploaded images, yet the agent called `view_image` 59 times. One website task downloaded stock photos and browsed them in batches, about 110 images, then ran out of turns without delivering anything.
- In 3 of 9 runs the visual check was skipped because reasoning used up the output-token budget.

**Investigation**
- I compared the agent with how I (Claude Code) verify pages: read text and structure first, take a screenshot only when the appearance is the thing being checked, take one at the end of a batch of actions, and always look with a specific purpose, never to browse. The agent did the opposite and treated image viewing as a casual tool.
- I screenshotted the full pages, after scrolling to the bottom, of 9 website pairs built for the same prompts before v3.10 and on v3.10.1, and compared them side by side. Seven pairs were on par, one pre-v3.10 site had an entire empty section (and had still "passed verification"), and the agent viewing images during the build did not make the design itself any better.
- The v3.10.1 visual check stopped 4 sites. Two were real (dark grey text on black; a missing mobile illustration leaving a screen-high gap) and two were false positives ("everything below the fold is black", caused by scroll-triggered fade-ins that never fired).
- v3.10.2 added "scroll down and back before the screenshot" and the batch got slower (26.6 minutes). Reproducing the same steps locally showed that 6 of the 9 sites use `scroll-behavior: smooth`, so `scrollTo(0,0)` animated for several hundred milliseconds. At screenshot time `scrollY` was still around 1,100, the fixed navigation bar was captured in the middle of the page, and the model reported "navigation overlapping content".
- Decks: I went through all 42 pages of the 6 decks generated earlier and found no layout problems. They come from a fixed layout, and programmatic checks already cover blank pages and font sizes, so no visual check was added.

**Root cause**
- The value of vision is stopping broken pages before delivery, not letting the agent look at its own work along the way. Given the tool on every task, the model used it to pick stock assets and to self-check repeatedly, which only added turns.
- The page state at screenshot time must be deterministic: animations triggered and scrolling actually stopped at the top. Otherwise the model judges an in-between frame, and every false positive becomes a fix round.

**Fix**
- v3.10.1: at most 4 `view_image` calls per task; visual-check output limit raised from 4,000 to 16,000 tokens; desktop width in the prompt corrected to 1440.
- v3.10.2: `view_image` is offered only when needed, i.e. when the user uploaded images or in a fix round after the visual check failed, and the base prompt no longer lists it. Before the screenshot the page is scrolled top to bottom and back to trigger fade-ins.
- v3.10.3: before scrolling, `scroll-behavior` on html and body is set to `auto !important`, jumps use `behavior: 'instant'`, and after returning to the top the script polls until `scrollY === 0` (up to 2 s) before taking the screenshot.
- `preview_frames` stays for video, since frames are the only way to check an animation. No visual check for Word, Excel or decks.

**Results** (same prompts, same temporary quota; in the v3.10.3 run one website task failed to submit because of a load-test script error, so it covers 13 tasks)

| | Before v3.10 | v3.10.0 | v3.10.1 | v3.10.2 | **v3.10.3** |
|---|---|---|---|---|---|
| Succeeded | 14/14 | 12/14 | 14/14 | 14/14 | **13/13** |
| Batch time | 13.2 min | 19.9 min | 19.6 min | 26.6 min | **17.7 min** |
| Median website task | 536 s | 836 s | 719 s | 923 s | **596 s** |
| Median deck / Word task | 197 / 323 s | 362 / 569 s | 294 / 394 s | 287 / 514 s | **184 / 375 s** |
| Model calls | 238 | 296 | 289 | 391 | **213** |
| Median wait for a model slot per task | 66 s | 145 s | 154 s | 220 s | **90 s** |
| Agent viewing images (no uploads) | — | 59 | 13 | 6 (fix rounds) | **0** |
| Sites flagged with serious visual issues | — | 2 | 4 (2 real, 2 false) | 6 (mostly false) | **0 (I checked all 8 mobile layouts by hand: all fine)** |
| Peak server memory pressure | — | 31% | 11% | 2.6% | 13.8% |

**Lessons learned**
- Copy how people verify: read structured information first, and look at images once, with a clear purpose. The more casually a tool is offered, the more a model will overuse it.
- Grant capabilities on demand. The tool list is itself a prompt, so don't offer a tool where it shouldn't be used.
- With an LLM as reviewer, a false positive costs a full fix round. Make inputs such as screenshots deterministic and reproducible before worrying about how accurate the judgement is.
- Re-run the same real tasks after every change. The v3.10.2 "fix" made things worse, and it took the re-test data plus a local reproduction to find out why.
- The sample is small (9 websites per run) and the tasks themselves are noisy. The conclusion is "back to around the baseline", not "faster than the baseline".

## 14. Following templates: letting the agent see uploaded files as they really look (v3.11.0 → v3.11.1)

**Symptom**
- One of the most common requests is "write it using this template": a university lab-report Word file or a company PowerPoint template, with the format kept exactly.
- Before v3.11 the original file was in the sandbox, but the prompt only explained how to extract text (`soffice --convert-to txt`, `unzip -p word/document.xml`), and `view_image` was only offered when images were uploaded. The agent could not see what the template looked like, so it generated a new file from scratch with docx or pptxgenjs, losing margins, headers and footers, the style sheet and the slide masters.

**Investigation**
- I itemised a real "lab preview report" template:
  - A4 paper, with 2.5 cm top and bottom margins and 3.2 cm left and right margins;
  - a footer with hard-coded text;
  - a 3-row table with merged cells and 6 cells to fill in;
  - a title in Chinese "small size 1" (24 pt);
  - 43 empty paragraphs left under the "Principles" heading.
- That information comes in two kinds:
  - layout you understand at a glance, such as the table structure and where the title sits;
  - format that has to be exact, such as font sizes, margins and style names.

  Images alone leave the exact values to guesswork, and a text description alone leaves the layout to imagination. The agent needs both.
- The most reliable way to "follow" a template is not to imitate it but to edit the original file. The style sheet, headers and footers, numbering and theme do not need to be copied, because they are already there.

**Fix (v3.11.0)**
- A new sandbox tool, `/opt/office/template.mjs`, depending only on jszip and xmldom:
  - `prepare` runs automatically after uploads are placed in the sandbox. It renders each file into page images (up to 6 pages) and writes a format sheet covering page setup, fonts and sizes, the styles in use, per-paragraph or per-slide structure, and table cells.
  - `edit` changes a copy of the template in place, following a JSON list of operations.
    - docx: replace paragraphs, insert paragraphs (copying the format of a model paragraph), fill tables, set cells, replace placeholders and delete paragraphs.
    - pptx: duplicate, delete and move slides, and replace text-box text while keeping bullet levels.
  - `compare` checks the result against the template: paper size, orientation, margins, headers and footers, default font, paragraph styles, slide size and theme fonts.
- When there is a template, `view_image` is offered. The prompt tells the agent to look at page 1 of the template, read the format sheet, then use `edit` on the original file. This takes priority over the usual "generate with the docx library" instruction.
- FinalCheck gained `verify.template`, which picks the template in one of two ways:
  - from a marker left by `edit`;
  - otherwise, when there is exactly one upload of the matching type and the request mentions a template or format.

  If the format does not match, the task goes back to the agent for a fix.
- The sandbox image runs a self-test at build time (including LibreOffice rendering), so a broken tool fails the build.

**What the production test found (v3.11.0)**
- I ran a task with the same real template. The agent followed the design exactly: it looked at 2 template pages, read the format sheet, edited the original file with `edit`, and FinalCheck passed all 3 checks. When I downloaded and rendered the result, though:
  - none of the 6 table cells were filled, even though the agent's summary said they were;
  - all body text was bold;
  - line spacing was far too large, because the agent had written its own script to patch the XML.
- Causes:
  - The model paragraph for `insertAfter` was taken from a node that the previous `setText` had **already made bold**, so every new paragraph became bold.
  - The format sheet did not list the cells to fill, and it counted table columns from the first row only. The merged table showed up as 3×2, so the agent went digging through the XML.
  - `edit` had no paragraph formatting options. The agent read the tool's source and wrote a post-processing script, hit the 12-turn wrap-up and never checked its own result.
  - `compare` checked format, not content, so it let the result through.

**Fix (v3.11.1)**
- Model paragraphs and tables are always copies of the template's **original** nodes.
- The format sheet now has a "fields to fill" section. Each empty cell gets a label (the text to its left in the row, or the column header) and a ready-to-use `setCell` call. Table columns are counted from the widest row.
- `compare` now checks content too. If none of the template's empty cells are filled, or the body text is identical to the template, the check fails.
- `edit` supports paragraph formatting (alignment, first-line indent, line spacing, space before and after, left indent, page break) and text formatting (bold, font, size, colour). OOXML elements are inserted in the order the spec requires.
- The prompt now tells the agent:
  - not to read `template.mjs`;
  - not to patch the XML itself;
  - to fill every table field first;
  - to report only what it actually did.
- I replayed the real operation list from the v3.11.0 run against the new tool. The bold and spacing problems were gone, and `compare` failed the empty table.

**Results** (same template and same request, production, real model)

| | Before v3.11 | v3.11.0 | **v3.11.1** |
|---|---|---|---|
| Agent can see the template | No (extracted text only) | Yes (2 page images) | **Yes** |
| How the file is produced | Generated from scratch with docx | Edited in place | **Edited in place** |
| Page setup / footer / style sheet | Lost | Kept | **Kept** |
| 6 table fields | — | 0 / 6 | **6 / 6** |
| Body formatting | — | All bold, broken spacing | **Matches the template (bold headings, monospace code)** |
| Does FinalCheck catch a bad result? | — | No (3/3 passed) | **Yes (empty table fails)** |
| Task time | — | 4 min 16 s (told to wrap up at turn 12) | **4 min 21 s (rendered pages 1 and 3 to check its own work)** |
| Template preparation cost | — | about 4 s per file | about 4 s per file |

**Lessons**
- The best way to "follow" a template is to edit the original, not to look at it and imitate it. Anything that can be inherited should not be rebuilt by the model.
- Give the model both a picture (the overall layout) and exact values (font sizes, margins), then list the things it is most likely to miss, such as the fields to fill, separately.
- A tool's defaults have to guard against misuse. A detail like "always copy the original node" is easy to miss in unit tests, and a real task exposed it straight away.
- Checks must cover "right process, wrong result". This time the agent followed every step as designed and still delivered a broken file. A check that looks at format but not content gives a false pass.
- After shipping, run a real task, download the result and look at it yourself. Passing FinalCheck does not mean the work is right.

---

## 15. Long tasks that don't end with nothing: time awareness, a rescue phase and resume (v3.12.0 → v3.13.1)

**Symptom**
- A user's long Word task (a carbon accounting calculation report for a refrigeration system) failed after 16 min 7 s: "(execution limit reached for this round, wrapping up) (total time limit reached, skipping the wrap-up request) Task failed: no Word document (.docx) in /workspace/dist (0 files)".
- All 16 minutes of work were lost. Replying "continue" could only start over, because the sandbox was deleted on failure and the workspace was not saved.

**Investigation** (Redis progress log + the tasks / task_ops tables)
- 9 turns, 86k output tokens, almost all of it reasoning; 967 s wall clock.
- Turns 5–9 each **thought for 175 / 191 / 129 / 188 / 233 s** and then sent one small probing command (checking fonts, probing the docx library's API with `node -e`): 916 s in total, 95% of the wall clock.
- A turn's reasoning is not carried into the next turn, so each turn planned the whole document again. The generator script was never written.
- The time limit was only checked at the start of a turn: the last turn started at 12 minutes and ran until 16.
- The failure path did not archive the workspace or write a handoff note, and a redelivery after a worker crash could only restart from the source as it was before the task.

**Root cause**
- There was only a hard "stop at the limit", with no soft constraint that reminds the model how much time it has used, so it kept planning instead of producing.
- Progress was saved only on success; a failure wiped everything.

**Fix**
- **v3.12.0**
  - **Time-based reminders**: at 40% of the time budget with no deliverable, the agent is told to generate a first version on the next turn (unfinished sections marked "to be completed"); at 75% it is told to wrap up, or to generate the file right away if there is none.
  - **Rescue phase**: when the time or turn limit is reached with no deliverable, the agent gets 4 more minutes, up to 4 turns, with tools, for one job only: turn what it has into the file (`WORKER_RESCUE_MS`, default 240000, 0 disables it).
  - **Hard deadline per request**: a model request still running 2 minutes past the limit is aborted and the task wraps up as a timeout instead of overrunning indefinitely.
  - **Save progress on failure too**: with no deliverable or a failed verification, the workspace is still archived and a deterministic handoff note is written (stop reason, existing files, last steps, an excerpt of the last reasoning). The message now says the progress was saved and that replying "继续" (continue) resumes from there; the next task in the same conversation gets the handoff note and the existing files.
  - **Periodic checkpoints**: the workspace is archived every 3 minutes while running (when files changed); a broker redelivery restores the latest checkpoint and tells the agent to continue from the existing files.
  - Word prompt: build long documents as a first version, then section by section; don't probe the API with a series of `node -e` commands.
- **v3.13.1**: the v3.12.0 production re-test showed that the turn soft limit fired first at turn 13, and because both reminders shared one flag, the 75% time reminder was never sent; there was still no deliverable, and the file appeared only about 1 s before the deadline. The two reminders are now tracked separately: at 75%, if there is still no deliverable, the agent is always told to generate it right away.

**Results** (production, real model, the same kind of 39-page calculation report)

| | before v3.12 | **v3.12.0 re-test** |
|---|---|---|
| Outcome | failed, 0 files | **done, 39-page docx (1661 paragraphs, 31 tables)** |
| Duration | 16 min 7 s (over the limit by 1+ min) | 15 min 19 s (within the limit) |
| Turns | 9, each thinking 2–4 min first | 38, a few seconds each in the second half |
| 40% reminder | none | sent at 6 min 50 s; the agent started writing the generator |
| 75% reminder | none | **swallowed by the turn reminder** (fixed in v3.13.1) |
| Replying "continue" after a failure | starts over | resumes from the checkpoint and existing files |
| Redelivery after a worker crash | redoes the task from the start | restores the latest checkpoint (≤ 3 min of progress lost) |

**Lessons**
- Give an agent two layers of constraints, soft reminders and a hard deadline. With only a hard deadline the model keeps thinking until it is cut off; asking for a first version early guarantees there is something to deliver.
- The failure path must save state just like the success path. Resuming is only possible if the progress still exists at the moment things break.
- Two reminders sharing one flag is classic state coupling. It only showed up because another reminder happened to fire first in the production re-test, so always read a real task's timeline after shipping.

---

## 16. Delivering several files at once: every file viewable, downloadable and checked (v3.13.0)

**Symptom**
- A user asked a Word task to fill in templates for three experiments, a preparation report and a lab report for each, and the agent produced six `.docx` files. The chat summary listed all six, but the result card and preview panel showed, and let the user download, only the first. The user asked why they had made six but could only view and download one.
- This was not only a display problem: FinalCheck also checked only the first file, so if any of the other five did not open, nobody would know.

**Investigation**
- I followed the data path to find where "several files" became one:
  - Upload: `uploadDir` publishes everything in dist under `<taskId>/`, so all six files were in object storage. **Nothing was lost here.**
  - Artifact index: `findOfficeFile` was `files.find(...)`, which returns only the first match. `task.url` pointed to that file, and it was the only one recorded as `docx` in the `artifacts` table; the rest were recorded as `site`. **From this step on, only one file was left.**
  - Result message: `task_result.files` had been designed only for slides (the pptx plus its pdf), and Word and Excel tasks did not write it. The front end had no URLs for the other files.
  - Verification: both document verification and the v3.11 template comparison called `findOfficeFile`, so they also checked only the first file.
  - Front end: the result card assumed an Office task means one preview image and one download button.
- Conclusion: every file had been published; what was lost was the list. The assumption that "one task = one file" was built into four places.

**Root cause**
- The implicit assumption that a task delivers a single Office file lived in the artifact index, the result-message format, verification and the UI at the same time. The prompt said "the final artifact is one `.docx` file", but when the user explicitly asks for several, the agent follows the user, and the assumption breaks.

**Fix (v3.13.0)**
- **worker**: a new `deliverables.ts` module made of pure functions, all unit-tested.
  - It lists every deliverable in dist (docx / xlsx / pptx / pdf / csv). Sorting understands Chinese numerals, so "experiment 1 < experiment 2 < experiment 10". Office lock files and hidden directories are not counted as deliverables.
  - Document verification now runs for each file, up to 8. Each file takes its own heavy-work token, so a multi-file task does not hold the queue for long and other tasks can run in between.
  - The per-file results are merged into one report, and each check is prefixed with its file name. If any file has a real problem, the task goes back to the agent for a fix.
  - Template comparison also runs per file. When the user provides several templates, each output is paired with a template by file name, scored by longest common substring after generic words such as "template" or "blank" are removed. For example, "Experiment 1_Preparation report" pairs with "Preparation report template".
  - `task_result.files` in the result message now lists every file, each with its own preview image (`preview.png`, `preview-2.png`, …) and size. With two or more files, a zip is also built for "Download all". The zip uses STORE (no compression, because a docx is already a compressed archive) and stores file names as UTF-8. `task.url` still points to the first file, so older front ends keep working.
- **web**:
  - The result card has a file list: clicking a row switches the preview image and the main download button above it, the eye button enlarges the preview in the side panel, every row has its own download, and there is a "Download all" button.
  - The preview panel has a file switcher at the top. Files without a preview show a prompt to download instead. On phones, each row is 44 px tall for touch.
- Prompt: when the user asks for several documents, write each one to its own file, with a name that says which one it is.

**Effect** (production, real model; the task was "generate 3 Word files: meeting minutes for Monday, Tuesday and Wednesday, one file per day")

| | Before v3.13 | **v3.13.0** |
|---|---|---|
| Files visible on the result card | 1 / 3 | **3 / 3 (a list, with sizes)** |
| Files downloadable | 1 / 3 | **3 / 3, plus a "Download all" zip (3 files, 53 KB, verified by extracting it)** |
| Preview images | 1 (first file only) | **3, switchable on both the card and the panel** |
| Files checked by FinalCheck | 1 / 3 | **3 / 3 (about 8 s each, 24 s in total)** |
| Outputs compared against a template | the first | **every output, against its matching template** |
| Publishing overhead (3 preview uploads plus the zip) | — | about 1 s |
| Total task time | — | 4 min 48 s |
| Mobile layout (375 px) | — | no horizontal overflow; 44 px file rows; files can be switched in the bottom sheet |

**Lessons**
- "A list collapsed to its first item" is a common regression. `find` and `[0]` are easy to write, but each one decides for the user that they only want one thing. At every step from producing an artifact to showing it, ask whether this is one item or many.
- Trace the data path step by step to find where something is lost. Here the files had been uploaded all along and only the index was missing, so the fix was cheap and needed no sandbox image change.
- When you start doing something per item, think about the total: cap it (8 files) and queue each item separately so one task cannot take over a shared resource.
- Stay backward compatible: `task.url` is unchanged, the new fields are optional, and single-file tasks look and read exactly as before. Older front ends and older tasks are unaffected.

---

## 17. Packaging: anyone can install with one command, and our own deploys are recorded and reversible (v3.14.0 → v3.14.1)

**Symptom**
- The repo was public and images were already on GHCR, but nobody else could install from the `k8s/` manifests:
  - They hard-coded our domains and fixed in-cluster IPs. Image versions were placeholders the maintainer swapped in with `sed` at deploy time.
  - The 5 password Secrets (database, Redis, RabbitMQ, object store) had to be created by hand.
  - There were no deployment docs and no sizing guidance.
- Our own deploys were "`sed` the version, then `kubectl apply` file by file": no deploy history, and rolling back meant editing by hand.
- The repo's Releases and Packages sidebars were empty. Images were not linked to the repo, and there were no versioned releases.

**Investigation**
- Walked every manifest and grouped the hard-coded values: A domains and ingress, B passwords and keys, C capacity (sandbox concurrency, quota, per-service memory), D storage (disk size, storageClass), E images and versions.
- Group C is made configurable only. Auto-sizing from the machine is left for later.
- Our production shape differs from the common case. We terminate TLS on a host nginx that forwards to fixed IPs; most k3s users rely on the built-in Ingress. So the chart defaults to Ingress, and our shape lives in `examples/host-nginx.yaml`.

**Root cause**
- The manifests were written for one machine, not as a fill-in form for anyone. Deploys depended on remembered steps, and no tool recorded them.
- Image builds didn't declare their source repo, so GitHub never linked them to it.

**Fix**
- **v3.14.0: Helm chart (`charts/fcloud`)**
  - One `values.yaml` holds every tunable: domains, model, image version, sandbox capacity, per-service resources and disks. Everything else is templated.
  - Random passwords are generated on first install and read back with `lookup` on upgrade, so they never change. Data and passwords carry `resource-policy: keep` and survive uninstall.
  - Data-service pod templates get no new labels, so upgrading the chart never restarts the database.
  - Ingress by default, plus a small read-only nginx "files gateway" serving `/p/<taskId>/`. It matches production: only GET and HEAD are allowed, everything else is a 404.
  - New `docs/SELF-HOSTING.md`: install, upgrade, rollback and sizing. Only the 2-core / 4 GB tier was load-tested; the others are marked as extrapolated.
  - New CI `helm.yml`: a fresh k3s on a GitHub runner installs from scratch, upgrades once (passwords unchanged, MySQL not restarted), exercises site, API and files through the Ingress (including a Chinese filename), and checks sandbox security and worker permissions. The first 3 failures were all wrong test expectations:
    - rejected writes to `/p/` return 404, not 403;
    - `kubectl auth can-i` exits with code 1 when the answer is no;
    - the worker restarts a few times while its dependencies start.
- **Adopting production (not reinstalling)**:
  - Rendered the chart with production values and compared it to the live cluster with `kubectl diff`. Nothing was removed, ConfigMaps were identical and images were unchanged.
  - The only differences were Helm labels and annotations, a config checksum on api and worker (one rolling restart each), and an idempotent bucket-init job.
  - We then labelled the existing resources as Helm-managed and ran `helm upgrade --install`, which created revision 1.
- **v3.14.1: real releases**
  - Image builds now carry OCI source labels (`org.opencontainers.image.source` and others), so the images appear in the repo's Packages sidebar.
  - New CI `release.yml`: when the version changes and images have built, it does three things, once per version:
    1. tags the images with the version (`:3.14.1`);
    2. pushes the chart to `oci://ghcr.io/seaninai/charts/fcloud`, with the released chart pinned to that version's images;
    3. creates a GitHub Release with notes taken from the CHANGELOG.
  - Production was upgraded straight from the published chart (`helm upgrade fcloud oci://… --version 3.14.1`), creating revision 2.

**Results**

| | Before | **After** |
|---|---|---|
| Third-party install | Not possible (hard-coded domains and IPs, manual `sed` and Secrets) | `helm install fcloud oci://ghcr.io/seaninai/charts/fcloud --version 3.14.1 -f my-values.yaml` |
| Source checkout needed | Yes | No |
| Passwords | 5 Secrets by hand | Generated, stable across upgrades, kept on uninstall |
| Our deploys | `sed` plus several `kubectl apply`, no history | One `helm upgrade`, recorded in `helm history` |
| Rollback | Manual edits | `helm rollback fcloud <revision>` |
| Production adoption | — | 0 restarts of database, Redis, RabbitMQ or object store; no downtime |
| Deployment tested | Never | Every chart change: fresh k3s install, upgrade and real requests |
| Repo homepage | Empty Releases and Packages | v3.14.1 Release; chart and images in Packages, pullable anonymously |
| Real task after deploy | — | Single-page site task finished in 2 m 23 s, FinalCheck 10/10, published URL returns 200 |

**Lessons**
- "Runs on my machine" and "others can install it" are different things. The gap is turning hard-coded values into a form, plus a test that installs from nothing.
- Adopt production instead of reinstalling it. Render first, `diff` to confirm only labels change, then label the resources so the tool takes over. Data services never need to move.
- Early CI failures are often wrong expectations. Each time, first decide whether production already behaves that way or it's a real bug, then fix the test or the code.
- Changing how you deploy regenerates every piece of configuration. A health check only proves the site opens; only a real task proves the whole chain is connected.

---

## 18. One set of file limits, previews of every page, and template reports without a blank half page (v3.14.2 → v3.15.2)

**Symptom**
- Uploads, deliverables and verification each had their own limit: 8 uploads, unlimited deliverables, 6 verified. With 8 Word files, 2 went unchecked and nothing said so.
- The "remember" step in chat expanded to just the word "remember" — expanding added nothing.
- Multi-file previews showed only a screenshot of page 1 of each file.
- A user filled in a teacher's lab-report template: the bottom half of page 1 was blank, all the content sat on page 2, and it started with a repeated line of course name, student and ID.
- Single Word tasks still showed only the first-page image (found by testing after v3.15.0 went live).

**Investigation**
- Limits: listing the constants in api, worker and web showed three values that disagreed, and nothing reported which files were skipped.
- Preview: verification already converts Word to PDF with LibreOffice, but only page 1 was exported and turned into a PNG; the PDF was thrown away with the sandbox.
- Blank half page: pulling the user's original template from object storage and unzipping it showed the **template itself** has a page break after the instruction line, followed by 40 blank lines for handwriting. Our parser (`template.mjs outline`) described that paragraph only as "(empty)", so the agent couldn't tell where page 1 ended.
  - My first guess was "the agent inserted a page break", and I added a rule against it. Unzipping the original proved that wrong, so I fixed the parser instead.
- Single file without a PDF: in the database, single-file results had no `files` list at all, so the PDF was generated but never referenced.

**Root cause**
- Limits lived in three places and drifted apart; there was no shared constant.
- The preview was designed for "a glance", not for reading the whole file.
- The parser described text and formatting but not invisible structure such as page breaks. The agent only sees our description; when the description has gaps, the agent gets it wrong.
- v3.15.0 wired up the multi-file path only; single files go through an older path.

**Fix**
- **v3.14.2**:
  - Shared `LIMITS` constant: up to 15 uploads, 200 MB total; deliverables and verification both capped at 8.
  - Above 8, an extra check says "N more files were not verified one by one" instead of skipping silently.
  - "Remember / forget" show a fixed outcome ("Remembered 1 item") with no memory content, for privacy; a row whose expanded text repeats the title no longer expands.
- **v3.15.0**:
  - Verification exports the whole file to PDF (up to 60 pages / 25 MB, `%PDF-` header checked), stores it at `__checks/preview-N.pdf` and records it as `files[].pdf`.
  - The preview panel puts file tabs at the top and shows the browser's PDF viewer (iframe) below: scroll and zoom. Mobile browsers mostly can't embed PDFs, so phones keep the first-page image plus an "open the full PDF" link.
- **v3.15.1**:
  - The parser marks `[page break: the rest is on the next page]`, plus page-break-before and section breaks.
  - The rule now matches how a person fills a form: write right after the instruction; delete unused blank lines and the break; keep the "supervisor / date" signature line; don't repeat details already in the table.
  - Because the sandbox tool changed, the sandbox image tag (source-tree SHA) changed too, and the deploy waited for the new sandbox image.
  - Slides previews went back to the first-page image: the delivered PDF is served as an attachment, so embedding it triggers a download.
- **v3.15.2**: single Office files are listed in `files` too; a single-file screenshot has no `file` field, so it is attached to that one file.

**Results**

| | Before | After |
|---|---|---|
| Upload / deliverable / verify limits | 8 / unlimited / 6, set separately | 15 (≤200 MB) / 8 / 8, one constant |
| Over the limit | silently unchecked | a check names what was skipped |
| Preview | page-1 screenshot per file | whole PDF, file tabs, scrollable |
| Extra storage per preview (2-page Word) | PNG ≈ 420 KB | plus PDF ≈ 200 KB (smaller than the image) |
| Lab-report template | blank half page, repeated header line | content follows the instruction, signature line kept (verified with a real task) |
| Single Word preview | first-page image | whole PDF (verified with a real task) |

**Lessons**
- An agent's mistake is often a gap in what we told it. Check what it saw before blaming it.
- Base a diagnosis on the raw data: unzipping the user's template overturned my first conclusion.
- A feature must cover every entry point: multi-file and single-file take different paths, and testing one misses the other. After each release, run a real task down each path.
- When CI fails intermittently, first check for an outside cause — this time an npm package was half-published. Confirm the cause before re-running, and log the underlying issue (unpinned dependencies) as follow-up work.

---

## 19. Edits replace in place, a redesigned home screen, and a site search engines can find (v3.15.3 → v3.15.5)

**Symptom**
- After editing the last message and pressing "Resend", the old message and its reply stayed and a new turn appeared below; the model saw both versions.
- New-chat home screen: five cards in two columns, the last one alone; the card text touched the edges.
- The sidebar showed only three small dots for "working", easy to miss.
- The user could not find the fcloud site in search, while the finalcheck site on the same server could be found.

**Investigation**
- Editing: the front end just called "send" again with the new text; the back end never knew it was an edit.
- Cramped cards: the browser's computed style showed `padding: 0`. The generic rule `.wb button { padding: 0 }` (a class plus a tag) beats `.wb-cap` (one class) on specificity, so the card's own padding never applied.
- SEO: fetching both sites' home page, `/robots.txt` and `/sitemap.xml` with `curl`:
  - finalcheck's home HTML has about 7,500 characters of readable text; fcloud's has an empty `<div id="root">` that only JavaScript fills in.
  - fcloud's `/robots.txt` and `/sitemap.xml` returned the home page HTML — swallowed by nginx's SPA fallback (`try_files $uri /index.html`).
  - No canonical, share cards or structured data; the favicon was an inline `data:` URI that search results can't fetch.

**Root cause**
- There was no "replace" operation, so the front end could only send a new message.
- CSS specificity: a generic reset rule was more specific than the component rule and silently overrode it.
- A single-page app is crawler-unfriendly by default: content is built in the browser, and Baidu, Bing and most AI crawlers don't run JavaScript; the fallback rule also turned every crawler file into the home page.

**Fix**
- **v3.15.3 edit-replace**:
  - The send endpoint takes an optional `replaceMessageId`. Only the last user message can be replaced; a running reply or task returns 409.
  - In one database transaction, delete that message and everything after it, then insert the new one.
  - Tasks from the replaced turn keep their rows (billing, artifacts), but the conversation detail only shows tasks still referenced by a message or still running; the worker's previous-handoff lookup applies the same filter.
  - The front end hides the old turn while sending and removes it locally on success.
- **v3.15.3 home screen**: logo glow and a larger heading; five cards in one row, 3 + 2 on narrower screens, two columns plus one full-width row on phones; the selector became `.wb .wb-cap` to beat the generic rule.
- **v3.15.4**: a gold shine sweeps the title of the working conversation (`background-clip: text` plus an animated background position); plain gold with reduced motion.
- **v3.15.5 SEO**:
  - Prerender the home page at build time (`vite build --ssr` plus `renderToString`) into `dist/index.html`; keep the empty shell as `app.html` for other routes.
  - nginx serves the prerendered page for `/`, serves `robots.txt`, `sitemap.xml` and `llms.txt` as files, and falls back to `app.html` for everything else.
  - Added robots (blocking /app, /admin, /api), a sitemap (home + 28 template demos), llms.txt, canonical, Open Graph / Twitter cards (1200×630), JSON-LD and a crawlable favicon.
- **Deploys** now wait until no task is running on the server before `helm upgrade`, so user tasks aren't interrupted.

**Results**

| | Before | After |
|---|---|---|
| Editing a message | old turn kept, new turn added | replaced in place; the model sees only the new one (integration test) |
| Home cards | two columns + one alone; zero padding | five in a row / 3+2 / two columns on phones; 16px padding |
| Home text visible to crawlers | ≈ 0 | ~18.5k characters of HTML (heading, products, 28 work links) |
| `/robots.txt`, `/sitemap.xml` | returned the home page HTML | 200 with the right content type |
| Share cards / structured data | none | Open Graph + Twitter + JSON-LD |

**Lessons**
- When a style doesn't apply, read the browser's computed value first, then find what overrides it. Keep generic reset rules as unspecific as possible.
- Editing history needs a real back-end operation ("replace"), not a front-end imitation — and a decision about what happens to data linked to the deleted part.
- Before shipping an SPA, look at it as a crawler: `curl` the raw HTML and check that robots and sitemap are real files. Prerendering (SSG) is the cheapest fix.
- Getting indexed also needs a webmaster console (Google Search Console and the like) to verify the site and submit the sitemap — only the site owner can do that.

---

## 20. Model-service errors: retry in place, tell retryable from fatal, and trip a breaker when the quota runs out (v3.15.9)

**Symptom**
- Of 343 production tasks (2026-12-03 → 12-16), 27 had been re-run as a whole: 10 succeeded after a re-run and 17 still failed after 3 attempts.
- **14** of those 17 failures happened in one 17-minute window on 12-13, all with the model gateway returning `HTTP 400 tier_limit_exceeded`. Each task took 94 s on average to fail, and the user saw a truncated chunk of English JSON.
- Two worse cases follow from the same design:
  - a single gateway timeout at turn 15 restarts the whole task;
  - when the API quota runs out, **every task of every user** fails 3 times on its own, and no admin is told.

**Investigation**
- Following one model-request error upward:
  - `llm/openai.ts` throws `LLMHttpError` on any non-2xx, with no retry;
  - `agent/loop.ts` doesn't handle it and rethrows (its comment says "the lifecycle layer retries");
  - the `catch` in `queue/lifecycle.ts`: while `attempt < 3`, it puts the task back to queued, publishes an `attempt+1` message to the retry queue (30 s TTL) and destroys the sandbox.
- So the retry unit was the **whole task**. Each retry cost:
  - a 30 s wait (retry-queue TTL);
  - a new sandbox;
  - the agent's entire context (the reasoning and tool results of the previous N turns);
  - files restored only from the last periodic checkpoint (every 3 minutes), so up to 3 minutes of changes were lost;
  - and the agent was **not told** the restored files were its own half-finished work (only the worker-crash takeover path added that note).
- Errors weren't classified: quota exhaustion (402) and an invalid key (401), which no number of retries can fix, were also run 3 times.
- A bug turned up along the way. The model queue (llm-gate, 3.5.0) treated every 429 as "plan concurrency exceeded" and backed off to re-queue. OpenAI-style gateways also return 429 when the **quota is exhausted** (`insufficient_quota`), so a dead quota kept waiting until the queue's limit.

**Root cause**
- There was a single retry layer, at the **coarsest grain** (the task). Transient faults should be absorbed at the finest grain, the single request.
- No distinction between retryable and non-retryable errors.
- No global view: quota exhaustion is a **system-level** failure, but it was handled as many independent task failures, and nobody was notified.

**Fix** (three layers, each owning one class of error)

```
A model request fails
   │
   ├─ transient (timeout / dropped stream / 5xx / 429 rate limit / network) ─▶ ① retry the request in place; the agent never notices
   │                                                                             still failing ─▶ task-level retry (checkpoint first, tell the agent to continue)
   ├─ fatal (402 quota / 401·403 key) ────────────────────────────────────────▶ ② stop at once + ③ breaker opens, site-wide pause in the queue
   └─ other (400 bad request, …) ─────────────────────────────────────────────▶ no retry, unchanged
```

- **① Request-level retry** (`worker/src/llm/retry.ts`)
  - Retries only transient errors: 408/409/425/429/5xx/52x/529 and network errors (`fetch failed`, `ECONNRESET`, `terminated`, …).
  - Up to 4 attempts. Delay: `1s × 2^(n-1)`, capped at 20 s, times a random factor in [0.5, 1) (equal jitter). The randomness stops dozens of tasks from retrying in the same millisecond and knocking a just-recovered service over again (the thundering herd).
  - It honours `Retry-After` from the server (both the seconds and the HTTP-date forms, capped).
  - The wait is abortable: a user cancel, a task deadline or a worker shutdown stops it at once instead of sleeping it out.
  - The retry wraps **outside** the model queue: each attempt queues for a fresh slot, and no slot is held while backing off. When the queue is on, "concurrency exceeded" is still left to the queue, so there are never two layers retrying the same thing.
  - An `onRetry` callback fires before each retry: the agent loop drops the half-streamed reasoning from the failed attempt and shows the user "model service hiccup, retrying in N s".
- **② Error classification** (`worker/src/llm/errors.ts`)
  - `classifyLlmError` returns one of `canceled` / `transient` / `fatal(quota|auth)` / `other`.
  - At the task level a `fatal` error saves a checkpoint and **no longer runs 3 times**. The message becomes plain language, e.g. "AI service quota exhausted".
  - `isLlmQuotaExhausted` moved into the shared package, and the queue's `isLlmConcurrencyLimit` now excludes quota exhaustion first, fixing the bug above.
- **③ Circuit breaker** (`worker/src/llm/breaker.ts`, state in Redis, shared by every worker)

```
CLOSED (normal) ──fatal error──▶ OPEN (cooldown: new tasks go straight back to the queue; no sandbox, no model call)
   ▲                                │ cooldown ends (key expires)
   │ probe request succeeds         ▼
   └──────────────────────── HALF-OPEN (SET NX probe lease: exactly 1 task allowed through)
                                    │ the probe hits a fatal error again
                                    └──▶ back to OPEN, cooldown doubles: 1 → 2 → 4 → 8 → 15 min cap
```

  - Redis keys: `open` (PX expiry = the cooldown), `tripped` (24 h; means "a probe is needed"), `probe` (SET NX PX, so there is only ever one prober; the probe task hands it back when it ends) and `trips` (consecutive trips within an hour, which sets the cooldown).
  - Every task asks the breaker on entry. While it is open, the task goes back to queued and onto the retry queue (asking again 30 s later) with **the same attempt number**, so no retry budget is spent. The message carries `pausedSince`, and the task only fails after a 6-hour pause, so nothing hangs forever.
  - A fatal error mid-run saves a checkpoint and re-queues the task with `resume`, so it continues after recovery.
  - After a top-up or a key change **nobody has to do anything**: the next half-open probe succeeds, the breaker closes, and the queued tasks run in turn.
  - Alert rule f: while the breaker is open it alerts every 30 minutes with the cause, the remaining cooldown and how it recovers.
  - Any Redis error means "allow" (fail-open). The breaker is a safeguard, and a fault in the safeguard must not stop normal traffic.
- **④ Checkpoint before a task-level retry**
  - Before re-queuing (while the sandbox is still alive) the workspace is archived once and the message carries `resume: true`.
  - After the new sandbox restores it, a note is appended to the task prompt: "the previous run failed half-way; the workspace was restored from the checkpoint; run list_dir and continue from the existing files instead of starting over".
- The new message fields `resume` and `pausedSince` are both **optional**. Old messages parse as before, so old and new workers can share the queue during a rolling upgrade (backward compatible).

**Results**

| | Before | After |
|---|---|---|
| One 503 / timeout / dropped stream | Whole task re-run: 30 s wait + new sandbox + agent loses all context | Same request retried in place after 1–2 s; agent and sandbox untouched |
| File progress | Restored from the last periodic checkpoint; up to 3 min lost | Saved right before the retry, nothing lost; the agent is told to continue |
| Quota exhausted / bad key | Every task runs 3 times (3 sandboxes) before failing; the queue also waited on quota 429s as if congested | Recognised on the first error; site-wide pause in the queue, 0 sandboxes, no retry budget spent |
| After a top-up | Failed tasks stay failed and must be resubmitted | The half-open probe succeeds and paused tasks carry on automatically |
| Does the admin know? | No (only indirectly, from the failure-rate alert) | Breaker alert: cause + remaining cooldown + how it recovers |
| Error the user sees | `LLM 请求失败 HTTP 402: {"error":...` (truncated English) | "AI service quota exhausted; the task is paused in the queue and continues automatically once the admin fixes it" |
| Tests | — | 40 new: classification, backoff, Retry-After, cancel during backoff, breaker state machine (in-memory Redis with a controllable clock), 9 task-level scenarios |

> If the 12-13 incident happened today:
> - `tier_limit_exceeded` (concurrency) is absorbed by the queue's back-off and re-queue, so it no longer fails tasks;
> - gateway 5xx errors are absorbed by the request-level retry;
> - a real quota exhaustion pauses the 14 tasks until recovery, instead of each failing after 94 s and spinning up 42 sandboxes for nothing.

**Lessons**
- **Retry at the finest grain.** A fault that a single request can absorb should never escalate into a task re-run. The coarser the retry, the more state and money it throws away.
- **Classify before you retry.** Transient errors (network, 5xx, rate limits) are worth retrying; deterministic ones (quota, auth, bad input) only waste resources and delay the moment the real problem shows.
- **Backoff needs jitter**, or every client retries at the same instant and the herd knocks the recovering service down again. Honour `Retry-After` when the server sends it.
- **System-level failures need a system-level response.** Quota exhaustion hits everyone, so one global switch (the circuit breaker) should pause, probe, recover and notify the admin, instead of every task hitting the wall on its own.
- The half-open state must let **exactly one** probe through (a distributed lock / `SET NX`); otherwise every queued task rushes in the moment it opens and they all fail again.
- A safeguard that breaks should **fail open**, so the protection never becomes a new single point of failure.
- Evolve message formats by adding **optional fields only**, so old and new versions can drain the same queue during a rolling upgrade.

---

## 21. See in the sidebar which conversations are working (v3.15.10)

**Symptom**
- When a conversation runs a task in the background, its sidebar row shows nothing; you have to open it to see that it is working.
- "Working" was three little dots that didn't look good, and finished or failed tasks left no hint at all.

**Investigation**
- The sidebar knew a single `runningId`, set by **the conversation page that is open** while it subscribes to progress. Switching away unmounts that page, `runningId` is cleared, and the background task becomes invisible.
- The list API `/api/conversations` returned only titles and timestamps, so the sidebar had no data about any other conversation's state.

**Root cause**
- The state came from the wrong place. Whether a conversation is working is a **server-side fact** (the tasks table, the reply marker in Redis), but it was inferred from the local state of whichever page was open.

**Fix**
- The list API now returns `activity` for each conversation: a correlated subquery fetches the latest task's "status:id" (using the existing `tasks(conversation_id, created_at)` index), and one Redis `MGET` finds which conversations have a chat reply streaming.
- The front end shows one dot in three colours: pulsing gold = working, green = finished and not viewed, red = stopped with a problem and not viewed.
  - "Viewed" is stored per task id in the browser, so the dot clears once you open the conversation. On first use all past outcomes count as viewed, so the sidebar doesn't turn green.
- Refresh policy: refresh once when the open conversation starts or stops working; every 5 s while anything is running (skipped when the tab is hidden); no polling when everything is idle. A refresh merges only `activity`, never overwriting titles or locally created conversations.
- The field is optional: with an older API the sidebar works as before, just without dots.

**Results**

| | Before | After |
|---|---|---|
| A background conversation is running | No mark in the sidebar; you had to open it | Pulsing gold dot within 5 s |
| Finished / failed | No hint | Green / red dot that clears once viewed |
| Extra requests when nothing is running | — | 0 (no polling) |
| Extra work in the list API | — | One index lookup per conversation + one Redis MGET |
| Tests | — | 10 new (7 front-end rules, 3 back-end mappings) |

**Lessons**
- For any state the UI shows, first ask where that fact actually lives. If it lives on the server, have the API return it instead of inferring it from one page's local state.
- Polling needs an off switch: poll only while something is actually changing, and pause when the tab is hidden.
- An "unread" style hint needs a way to clear, and its first release has to handle existing data; a screen full of hints is the same as no hint.

---

## 22. A model that overthinks, measuring reasoning effort, and wrong timers (v3.16.0)

**Symptom**
- "Make a web version of a fighting game": the model reasoned for almost 6 minutes, then failed with "output limit reached (reasoning used up the output tokens; no text and no tool call)". The whole task was re-run, the same thing happened 3 times, and the task failed.
- That task's card said "Worked for 6m 3s" although the user had waited over twenty minutes, and the chat reply above it said "Worked for 35ms", which was clearly wrong.

**Investigation**
- Output limits: 32768 tokens per task request, 16384 per chat request. A reasoning model's thinking counts as output, and this time all 32768 went to thinking.
- `LLMEmptyResponseError` was classed as "other" at the request level (retrying the identical request is pointless), so it bubbled up to the task level: **new sandbox, context lost, think it all over again**, quite likely for another 6 minutes and the same wall.
- Timers:
  - the task card used `finished_at − started_at`, but `started_at` is cleared every time a task goes back to the queue, so only the last attempt was left;
  - a chat reply had no start time, so the front end used "the start of the first tool call" instead. The chat agent thought for several seconds before calling the dispatch tool, which itself took 35 ms, so 35 ms is what showed.

**Root cause**
- "Reasoning ate the budget" is not an infrastructure failure but **model behaviour in the current context**; something fixable inside the same conversation was handled as a failure that needed a whole-task re-run.
- The timers used **a field that gets reset**, and "the nearest available stand-in" for the real start.

**Fix**
- The agent loop now catches this empty reply, appends "stop planning the whole thing; call a tool and start writing files now, writing big files in several steps" to the same conversation, and continues. At most 2 nudges per task; the third goes to the task level. The tokens the request spent are still counted (the error now carries `usage`).
- Reasoning effort is configurable: `CHAT_REASONING_EFFORT=low` for chat and `LLM_REASONING_EFFORT=medium` for tasks, sent as `reasoning_effort`; `off` leaves it out.
- Timers: a task counts from `created_at` (submission) to `finished_at`, and so does the live timer; a chat reply counts from the preceding user message.

**Measured: reasoning effort on the current model (deepseek-v4.1-flash-eco)**

Run from the production worker container straight to the model gateway, one request at a time, recording total time and `reasoning_tokens` from usage.

Chat prompt ("reply to the user in two or three sentences"):

| Effort | Total | Reasoning tokens |
|---|---|---|
| unset | 3.9 s | 87 |
| low | 4.3 s | 103 |
| medium | 4.5 s | 117 |

Work prompt ("plan + output the first 60 lines of index.html"), two rounds:

| Effort | Round 1 time / reasoning tokens | Round 2 time / reasoning tokens |
|---|---|---|
| unset | 59 s / 4624 | 127 s / 13115 |
| low | 50 s / 4548 | 41 s / 3218 |
| medium | 88 s / 9209 | 39 s / 3006 |
| high | — | 40 s / 3276 |

- The gateway accepts the parameter (no error), but **the same level on the same prompt varied 3×** between runs, while high and low came out almost the same. The model essentially doesn't adjust to the parameter; the spread is the model's own randomness.
- Chat is fast (about 4 s) whatever the level.
- So the settings follow product intent (chat low, tasks medium) and the parameter stays, taking effect automatically with a model that honours it. **The real protection is the in-place nudge above**: even a 13k-token think costs one extra turn instead of a whole re-run.

**Results**

| | Before | After |
|---|---|---|
| Reasoning uses up the output budget | Error → new sandbox → think again → usually hit it again; failed after 3 runs | One line appended to the same conversation, writing continues; at most 2 times |
| Task-card timer (retried task) | Last attempt only (6m 3s) | Real time from submission to finish |
| Chat-reply timer | Tool call only (35 ms) | From when the user sent the message |
| Reasoning effort | Not configurable | Set separately for chat / tasks, `off` to disable |
| Tests | — | 8 new (loop 2, client 2, chat 1, config parsing 1, timers 2) |

**Lessons**
- Separate infrastructure failures from model behaviour: the latter can often be corrected by one more line in the same conversation, far cheaper than a re-run.
- Measure before tuning, and **measure at least twice**: round one alone says "medium doubles the thinking; switch to low", and round two says the opposite. A single sample only tells you how big the noise is.
- Time things from a start point that **never gets reset and has a clear meaning** (submission time, the time the user sent the message), not from "whichever event is closest to the start".

---

## 23. Ask when unsure: the AI gives the user a multiple-choice question (v3.20.0)

**Symptom**
- For a request like "make an introduction", whether it should be a website or slides, who it's for and what style, the model could only guess. A wrong guess wastes a whole task (minutes and tens of thousands of tokens).
- The only rule was "if the request is unclear, ask in text", which left the user to compose an answer.

**Design trade-offs**
- **Form of the question**: one question + 2–4 options + a fixed "Type my own". Options make answering a single click; "Type my own" keeps the user from being boxed in.
- **Which agent**: chat only. The working agent runs in a sandbox, and pausing it to wait for the user would hold CPU and memory while the user might come back ten minutes later. The right moment is **before dispatching a task**: clarify in the chat, then dispatch.
- **Fitting into the existing flow**:
  - `ask_user` is a "terminal" tool like `build`: calling it ends the turn at once, and a `build` in the same turn is dropped (asking means it isn't decided yet).
  - The question streams as the reply text (not repeated if the model already said it); the options are stored in the message's `content.ask`, so they survive a refresh.
  - The user's choice goes back as **the next ordinary user message**, so the model's context is naturally "question → answer", with no new message type or API.
- **Guarding against overuse**: the tool description says "don't ask if a sensible default exists", "one thing at a time" and "at most once or twice per request"; the server validates arguments (trim, de-duplicate, truncate to 60 characters, keep 2–4, otherwise treat as no question).
- **Front end**: buttons show only under the latest reply and only while no turn or task is running; once the user answers and the chat moves on, they disappear.

**Results**

| | Before | After |
|---|---|---|
| A key decision is unclear | The model guesses, or asks in a paragraph | One question + 2–4 option buttons + "Type my own" |
| Cost of answering | Type it out | One click |
| Creates a task while asking? | — | No: a build in the same turn is dropped |
| Sandbox resources | — | Unaffected: it only asks before dispatching |
| Tests | — | 7 new (argument validation 1, parse / ignore / schema 4, buttons 2) |

**Checked live after release (fixed in 3.20.1)**
- "Make an introduction for my coffee shop": the model judged "a website" a sensible default and went ahead without asking, as the tool description says.
- "I'm meeting investors next week, help me prepare materials": the model offered 4 options (pitch deck / one-page Word summary / financial Excel / all three). Clicking "pitch deck" sent it as the next message, the buttons folded away, and the model started a 10-slide deck.
- Two problems found and fixed in 3.20.1:
  - The buttons had no border or background: the global reset `.wb button { border:0; background:none }` has specificity (0,1,1), higher than `.wb-ask-opt` (0,1,0); changed to `.wb .wb-ask-opt`. Unit tests run in jsdom, which doesn't compute styles, so only a real browser shows this kind of bug.
  - The question showed twice: the model had already asked it in its own words, and the server appended it again. Now it isn't appended when the reply already contains a question mark.

**3.22: turned into a card**
- User feedback: a row of small buttons with a few words each didn't say what each choice meant, and the question was easy to miss inside the reply. Modelled on Claude Code's "Your input is needed", it is now a card:

| | 3.20 | 3.22 |
|---|---|---|
| Question | At the end of the reply text | Its own line at the top of the card, marked "Your input is needed" |
| Options | A row of pill buttons, title only | Full-width rows, **title + one line on what happens if you pick it** |
| Own answer | A "Type my own…" button that jumps to the composer | An input right in the card; Enter sends |

- Data: options went from strings to `{ label, description }`; `normalizeAskUser` accepts both, so messages saved by 3.20 still render (title only).
- A different approach to the duplicate question: the stored reply **always contains the exact question** (answered messages and the model's history on the next turn both need to show what was asked), and the frontend removes that sentence from the text while the card is showing (`stripAskQuestion`). The 3.20.1 rule "don't append if there's already a question mark" is gone, since it could leave the real question out of the stored text.
- The question is no longer streamed, so it doesn't flash in the reply and then vanish when the card appears.
- All styles use theme variables (`--card` / `--edge` / `--well` / `--mute`); light and dark were both checked by screenshot in a real browser.

**Lessons**
- Human-in-the-loop is about **when you ask and what it costs**: ask where it's cheapest (in the chat, before dispatching) and make answering as cheap as possible (click instead of type).
- Reuse existing channels for new abilities: the choice is just an ordinary message, so model context, history and refresh recovery need no changes.
- Tell the model clearly **when not to use** a tool, and validate its arguments on the server rather than trusting the model's output.

---

## 24. Web game templates, and verification that never played the game (v3.21.0)

**Background**
- The goal was to have fcloud build a few web games for the template library as a showcase. The genres are the ones the open-source community builds most with AI (3D flight, survivor-like, vertical shooter, tower defense); every design is original.
- All four were run for real in production (one account, at most 2 concurrent tasks per user), then each was played locally in headless Chromium or with a real GPU.

**What actually happened to the four tasks**

| Game | What happened | Time | Outcome |
|---|---|---|---|
| Neon Survivor (Canvas 2D) | Passed first time | 17.6 min | 60fps, smooth with dozens of enemies on screen |
| Cloud Courier (three.js 3D) | On the first run dist was still empty at the time limit, so it went into the rescue phase; the rescued build had a ReferenceError and verification stopped it. Replying "continue" fixed it on the saved workspace | 26 min + 13 min | Passed; the best-looking of the four |
| Mushroom Forest Defense (Canvas 2D) | A network blip on the server cut the worker off from the sandbox; the task went back to the queue automatically and re-ran (attempt 2) | 26 min | Passed |
| Star Ring Defense (Canvas 2D) | **Passed all 10 verification checks, but crashed the moment you clicked Start**: `Cannot read properties of undefined (reading 'axisX')`, with no ship and no HUD | 13.8 min + one fix round | Passed after the fix |

**Investigation (how the shooter passed verification)**
- What the verification script does: open the page → collect console errors and failed requests → check horizontal overflow → scroll through and take screenshots → check internal links.
- It **never interacts with the page**. A game's first screen is just a Start menu; the real game code only runs after Start, so the crash never had a chance to happen.
- The visual check looked at a screenshot of the Start menu, which was of course fine too.

**Root cause**
- Verification stopped at "static page": enough for websites, a blind spot for interactive output that only starts when you click.

**Fix**
- A "smoke play" step in the verification script:
  - Detect a game: a visible canvas of at least 300×200 plus a control whose text starts with "开始 / Start / Play".
  - Many games only create the canvas after Start: with no canvas on the first screen, only real `<button>`s are clicked (never links), and play continues only if a canvas appears, so ordinary websites never get clicked away.
  - Real mouse / keyboard events over CDP: click Start → one press each of the arrow keys, WASD and Space → a few taps in the middle of the screen → wait 0.8 s.
  - Errors during this go into the console-error check, prefixed "(after clicking 开始战斗 to play)", so in the fix round the agent knows exactly how to reproduce it.
- One more line in the shared game requirements: "**build in steps**: get a minimal playable version built into dist first, then rebuild after each feature." It comes from Cloud Courier, which tried to write the whole 3D game in one go and still had an empty dist at the time limit.

**Results (the new verification script re-run locally on the real outputs)**

| Output | Old verification | New verification |
|---|---|---|
| Star Ring Defense (before the fix) | ✅ passed (10 checks) | ❌ stopped: TypeError after play (caught on desktop and mobile) |
| Star Ring Defense (after the fix) | ✅ | ✅ 0 errors in play |
| Neon Survivor | ✅ | ✅ 0 errors in play (no false alarm) |
| Mushroom Forest Defense (canvas appears after Start) | ✅ | ✅ recognised as a game and played, 0 errors |

- It adds about 5 seconds per viewport.
- Also fixed template search along the way: the word-splitting regex `/s+/` had lost its backslash (probably eaten by a heredoc), so "saas" was split into "aa".

**Lessons**
- Verification should **use the thing once, like a user**, not just look at it: for interactive output, "opens without errors" is a long way from "works".
- Run a new check on both a real failing sample and a real passing sample: it has to catch the bug and must not raise false alarms.
- Asking the model to "deliver a minimal working version first" is the cheapest defence against time limits: even if it can't finish, there's something to deliver.
- Spot-check things that "passed". This blind spot wasn't found by monitoring but by opening the result and playing it.

---

## 25. Math formulas shown as raw source (v3.23.0)

**Symptom**
- A user photographed three numerical-analysis problems. fcloud solved them correctly, but the reply was full of LaTeX source like `\(l_j(x)=\prod_{i\ne j}\dfrac{x-x_i}{x_j-x_i}\)` and lone `\[` `\]` lines, which made it unreadable.

**Investigation**
- The model writes standard notation: inline `\( \)`, display `\[ \]`, and sometimes `$ $` / `$$ $$`.
- The frontend's Markdown renderer is hand-written (for safety: escape all HTML first, then emit only a fixed set of tags). It supports headings, lists, tables, code, bold and links, and **no math at all**.

**Root cause**
- A missing capability, not a regression: it had been like this since launch; earlier test prompts just never included maths.

**Fix**
- Added KaTeX without breaking the existing safety model:
  1. Before escaping, pull formulas out and replace them with placeholders; `$` and `\(` inside code blocks and inline code are left alone.
  2. The rest of the text goes through "escape → recognise Markdown" exactly as before.
  3. Finally, swap the placeholders for KaTeX output. KaTeX runs with `trust:false`, so commands that could create links or arbitrary attributes (`\href`, `\htmlClass`) are unavailable, and `maxSize` / `maxExpand` stop a hostile formula from freezing the page.
- A single `$` follows pandoc's rule: no whitespace after the opening `$`, none before the closing `$`, and no digit right after it, so "apples $5, bananas $10" isn't taken as maths.
- Loaded on demand: KaTeX is its own bundle (261 KB), downloaded only when a reply contains a formula; until it arrives the formula shows as source, then it re-renders.
- A side benefit: since formulas are pulled out first, the bars in `\|x\|` inside a table cell no longer split the table.

**Results**

| | Before | After |
|---|---|---|
| `\( \)` `\[ \]` `$ $` `$$ $$` | LaTeX source | Typeset (fractions, sums, binomials, Greek letters, centred display formulas) |
| Formula inside bold | Source | Bold kept, formula rendered |
| Replies without maths | — | KaTeX not downloaded; first-load size unchanged |
| Security tests | — | `<img onerror>` and `\href{javascript:}` in a formula produce no tag or link |
| Tests | — | 7 new (detection, four notations, money, code untouched, security, unfinished formula, tables) |

- Checked by rendering the real reply from the screenshot in a real browser.

**Lessons**
- A hand-written renderer buys provable safety, at the cost of adding features yourself. When adding one, **keep the existing safety model** (pull out, escape, swap back) rather than switching the whole renderer to "trust the HTML" for one feature.
- Load heavy dependencies on demand so every user doesn't pay first-load cost for a minority case.
- Test with real user scenarios: for students doing homework this was "completely unusable", yet the test set had not a single maths problem.

---

## 26. Word from a template: tables squashed to a sliver, footer showing field code (v3.24.0)

**Symptom**
- A user uploaded two Numerical Analysis lab-report templates and asked fcloud to complete them. The preview had two obvious problems:
  - The result tables were squashed into a thin strip, with one character per line in each cell ("G a u s s" running vertically).
  - Every footer showed `PAGE \* MERGEFORMAT2` instead of a page number.
- Verification flagged "1 to review" but caught neither problem.

**Investigation**
- Downloaded the output and read `word/document.xml`:
  - Table 1 (the template's own header table) is 9229 dxa wide (about 16 cm): fine.
  - Tables 2–4, added by the agent, are only 661–741 dxa wide (about **1.2 cm**), 0.2 cm per column.
- Traced the source: the template tool `template.mjs` could only add a table **by copying one already in the template** (`like`), and had **no image operation**. This template has only the cover's header table, nothing to copy, so the agent wrote its own `post.mjs` to assemble table and image XML, and got the width units wrong.
- Footer: the XML is a standard page-number field (`fldChar begin / instrText PAGE / separate / 2 / end`) inside a content control (`w:sdt`); Word shows it correctly.
  - Local LibreOffice 26.8 converts it to PDF correctly.
  - A temporary Pod running the production sandbox image (LibreOffice **7.4**, the Debian bookworm default) reproduced `PAGE \* MERGEFORMAT2` on the same file.
  - Another temporary Pod with **25.2** from bookworm-backports rendered the page number correctly.

**Root cause**

| Problem | Root cause |
|---|---|
| Tables squashed | The tool lacked capabilities (no new tables, no images) → the agent bypassed it and hand-wrote XML → wrong units; verification didn't check table size |
| Footer field code | A bug in the sandbox's LibreOffice 7.4; the file itself is fine (only preview and verification screenshots were affected) |

**Fix**
- Gave the template tool the missing capabilities:
  - `table` without `like` → creates a **full text-width** table: width computed from the template's page width and margins, column widths shared out by content length (at least 8% each), single-line borders, a bold header row that repeats across pages, optional caption.
  - New `image` operation: png / jpg / svg (svg is converted to png at 2× resolution with the sandbox's Chromium), scaled down to the text width if larger, optional caption; the tool writes the media, relationship and content type itself.
  - The instructions now say "no suitable table to copy → leave out like" and "insert images with image, don't edit rels yourself".
- New verification check: a docx table narrower than 3.5 cm in total fails, telling the agent the unit (1 cm = 567 dxa) and how to fix it. It checks total width only, not single columns: layout tables with merged cells often have legitimate 0.5 cm columns.
- Sandbox image: LibreOffice now comes from bookworm-backports (25.2), and the build asserts version ≥ 25 so an old one can't sneak back in.
- Plain Word tasks (docx library, no template): the prompt says to use `WidthType.PERCENTAGE` 100% for table width instead of computing dxa.

**Results**

| Check | Before | After |
|---|---|---|
| This user's tables | Not caught | Tables 2–4 blocked ("1.3 cm total"); the template's own table not flagged |
| 3 earlier good Word files (11 tables) | — | 0 false alarms |
| New tables | Copy-only | Full text width (about 16 cm on A4); python-docx reads them back fine |
| Images | No operation | png and svg both work; a 30 cm image scales to the text width |
| Footer page number | 7.4: `PAGE \* MERGEFORMAT2` | 25.2: correct page number |

- The self-test (run during the image build) now covers new tables and images: table width ≥ 8000 dxa, image no wider than the text, media / relationship / content type all present.

**Lessons**
- **Where the agent works around a tool is where bugs come from.** The prompt already said "don't edit XML yourself", but when the tool lacks a capability the agent needs, it will work around it. The fix is to complete the tool, not to make the ban stricter.
- When "the preview is wrong", first separate **a broken file** from **a broken viewer**: converting the same file with another version tells them apart. Here one problem was in the file and the other in LibreOffice.
- Verification should cover errors a user spots at a glance: a quantitative rule like table width is cheap, but didn't exist before.
- Reproduce fixes in a production-identical environment (same image, same Debian release), not just on a local machine.

---

## 27. Memory not proactive enough (v3.24.0)

**Symptom**
- A user mentioned their university, major, job-hunting goal and current project in chat; fcloud saved none of it. When they asked "why didn't you save that?", it replied "You're right… saving it now:" and the reply stopped at the colon.

**Investigation**
- This account's memory table: over 11 days and 76 messages, the model saved only 3 entries **on its own**; the follow-up turn saved 3 more (studies / plans / project), all successfully.
- "Stopped at the colon": in that turn the model wrote "saving it now:" and called remember 3 times. The server's rule is "if the model already said something this turn, don't feed remember results back to it" (to avoid it repeating itself), so there was no further round and the reply ended at the colon.
- Two entries under the same topic (e.g. two "studies") are by design (merged only when content similarity ≥ 0.6; different facts are stored separately), not a bug.

**Root cause**
- The main chat model has to answer a technical question and remember to call remember at the same time; the latter often gets dropped. The prompt says "save proactively", but in long answers it rarely happens.

**Fix**
- **Parallel memory extraction**: when the user's message talks about themselves (first person, not very short) and doesn't explicitly say "remember", a dedicated small call runs **alongside** the main reply:
  - Input is only the existing memories and the user's last 4 messages (not the AI's answer, so the AI's guesses aren't stored as facts).
  - Only the remember tool is offered; the prompt lists what's worth keeping (school and major, job, city, job-hunting goal, long-running projects, preferences) and what isn't (one-off requests, the question itself, sensitive data).
  - Writes still go through the existing remember path (same sensitive-data filter, same-topic merge, 50-entry cap).
  - After the main reply finishes, it waits up to 6 more seconds so "saved" is stored with the reply; if it's slower, the memory is still written.
- **Division of labour to avoid saving twice**: when the user explicitly says "remember", the main model still calls remember (it knows what they mean) and no extraction runs. On turns where extraction runs, the main model doesn't get remember, and its system prompt says "this is handled in the background, don't call it".
- **Reply stopping at a colon**: if something was saved this turn and the reply ends with a colon, the server appends "Saved: studies, plans, project (see Settings → Memory)".

**Results**

| | Before | After |
|---|---|---|
| Saving | Depended on the main model calling a tool in passing: 3 proactive saves in 76 messages | A dedicated call picks facts whenever the user talks about themselves; the main reply isn't slower |
| "Saving it now:" | Reply cut off at the colon | A line listing what was saved |
| Saving the same thing twice | — | Explicit request → main model; otherwise → background; never both |
| Tests | — | 10 new (trigger, extraction request, recent messages, colon footer, system prompt) |

**Lessons**
- Asking a model to do something "on the side" gets low follow-through; splitting it into **a dedicated call** that does only that is far more reliable, and running it in parallel costs the user no waiting time.
- Once it's split out, define **who does what**, or both sides do it and duplicate; here the line is "did the user explicitly ask".
- A token-saving rule like "don't feed tool results back once the model has spoken" has side effects (replies cut off mid-sentence) and needs a fallback.

---

## 28. Agent tool design: long tasks that never deliver, and "continue" that only talks (v3.24.1)

**Symptom**
- A Word lab-report-from-template task hit its 19 min 51 s limit and only reported "plan settled, materials checked". Nothing new landed in `dist/`; verification flagged "3 tables are 1.2–1.4 cm wide" and "uses style af that the template doesn't have".
- The user replied "continue". The chat model answered "this time I'll regenerate it directly…" and stopped, **without starting a task**.

**Investigation**
- The run resumed the previous workspace, which held the agent's own `build1.mjs`: hand-written table XML converting widths as `w * 57` (should be 567, off by 10×). On resume the agent kept patching that script instead of switching to the `table` / `image` operations added in 3.24.0.
- The narrow-table verification message said "scale tblW / gridCol up proportionally", which effectively taught the agent to keep hand-editing XML.
- There was no "ship a first version early" rule: the time went to checking material and planning, so at the deadline the output was still last round's.
- The "continue" turn: the chat model produced text only and never called the task tool, and the server had no check for "said it would act, didn't".

**Root cause**
- Tool layer: the capability existed, but nothing steered the agent off its old path, and the error message pointed the wrong way.
- Rule layer: no "deliver first, polish later" within the time budget.
- Conversation layer: no check between "promised to act" and "actually acted".

**Fix**
- Verification message now says "delete these tables and rebuild them with template.mjs insert {table}; don't hand-write or hand-edit XML"; the style-mismatch message likewise points to tool operations.
- Prompt rule: a working file must exist in `dist/` before half the time budget is used; on resume, abandon a previous hand-written-XML script.
- Chat layer: when the last task failed or is unfinished and the user says "continue / redo", a text-only reply triggers one more request that must call a tool (not via `tool_choice: none`, which breaks the cache).

**Result**

| | Before | After (v3.24.1, tested in prod) |
|---|---|---|
| Resume path | Kept patching hand-written XML | Messages and rules point to `table` / `image` |
| Output at the deadline | Possibly nothing | A version must exist by half-time |
| "Continue" | Might only reply with text | Always starts a task: in prod, after canceling a task, "continue" hit the forced-tool rule and restarted work within 3.8 s |
| Caught in review | — | Not triggered while a task is still running (it would start a duplicate); the forced instruction is a user message, not a mid-conversation system message (some gateways reject those) |

**Lessons: general methods for agent tool design**

1. **A tool is a well-written fill-in-the-blank question.** The model reads descriptions, picks a tool, fills parameters, gets a result; the tool does the hard work. The skill is in writing the question:

| Technique | Example |
|---|---|
| Few required fields, defaults for the rest | Insert-table needs only `rows`; width defaults to full |
| Enums instead of free text | `align: left / center / right` |
| Description says when (not) to use it | "Use this for new tables; don't hand-write XML" |
| One tool, one job | Tables and images are separate ops |

   Trade-off: the more foolproof a tool, the more rigid, so there's usually a general escape hatch (`run_command`). This incident is the agent bypassing the foolproof tool via the escape hatch.

2. **Errors should be plain language plus a next step, not just a code.**

| Message | Effect |
|---|---|
| `error: 400` | The model guesses |
| "Table too narrow (1.2 cm)" | Knows what, not how |
| "Table too narrow (1.2 cm); delete it and rebuild with insert {table}" | Knows what and what to do next |

   Also separate **retryable vs non-retryable** (a timeout can be retried; bad parameters can't) and **tool failure vs wrong result** (the tool succeeds but the output is bad: only verification catches it, and its message needs a next step too).

3. **Recoverable state = checkpoints in three layers.**

| What | Where | In fcloud |
|---|---|---|
| What was said and done | Database | MySQL conversation, task and event records |
| What was produced | Object storage / disk / git | Workspace archive in S3 (sandboxes are destroyed after use) |
| Where we are | Database | The task's `handoff` summary |

   On resume you don't replay the full log into the model (too long, too costly); you give "handoff summary + recent messages + restored files". Comparable practice: LangGraph checkpoints every step to a database; Temporal records events and replays them; cloud coding agents keep chat in a database and code in container snapshots or git.

4. **Backend concepts and agents are the same toolbox.**

| Backend concept | In an agent |
|---|---|
| Retry + backoff | Retry or switch model on call failure |
| Circuit breaker | Stop when the budget is spent or failures repeat |
| Idempotency | "Continue" doesn't redo the same work twice |
| Message queue | Tasks queue, workers pick them up |
| Transactions | Task state and billing stay consistent |

- Focus learning on these general methods and backend fundamentals (Redis, SQL, queues, retries/breakers); domain detail behind each tool (Word XML, Excel formulas) can be looked up when needed.

---

## 29. No Python in the sandbox: lab reports could only copy numbers and charts from an example (v3.24.2)

**Symptom**
- Users ask for lab reports and coursework where the text itself says "run the calculations, put the data in the table, plot the curve". The sandbox had no python3 (the agent prompts even stated "the sandbox only has node, there is no python3"), so the agent had two choices: copy the numbers and charts from the example, or hand-roll an unreliable approximation in JS.
- The result was tables and charts in a report claiming "computed by me" that had nothing to do with the experiment the user asked for. Anyone could see they were pasted in.

**Investigation**
- Audited docx tasks in production: lab reports and coursework are a sizeable share, and for the ones with data tables or charts there is no calculation step anywhere in the agent's exec log; the numbers exist only as hard-coded literals in the file-generating script.
- Ran a real lab-report template (six blank cells to fill, experiment data plus a curve) through the agent: it filled the cells it could invent and left the chart blank; asked why it hadn't computed anything, it answered "the sandbox has no python".
- Checked the image: it does have LibreOffice, Chromium and ffmpeg, but no numpy / pandas / matplotlib.

**Root cause**
- The image was built as a general "delivery" environment: it can render, convert to PDF and take screenshots, but it carries no data-analysis toolchain. Report tasks weren't missing a plotting library; they were missing a runtime that can actually run the code.
- The prompt line that contradicted the image ("only node") reinforced the gap: the agent never even tried python and went straight to copying.

**Fix**
- Installed `python3` plus `python3-numpy` / `python3-pandas` / `python3-matplotlib` / `python3-pil` / `python3-openpyxl` with apt (not pip, so PEP 668 never bites and versions are reproducible).
- Wrote a global `/etc/matplotlibrc`: `font.sans-serif` starts with `Noto Sans CJK SC` (fonts-noto-cjk is already in the image), `axes.unicode_minus: False`; `MPLCONFIGDIR=/tmp/mpl` so the non-root user never fails to write the font cache.
- Build assertions: import all five modules; actually render a chart with a Chinese title and assert the PNG exists and stderr contains no `Glyph missing`.
- Added a "Data analysis and charts" prompt section (appended for every task type): when to use python, save charts as PNG (dpi 200), and how to put them into Word / PPT / Excel; code in a lab report must really run and its numbers must not be copied.
- Rewrote the three places in the prompts that claimed "the sandbox only has node, there is no python3" so they match the image.

**Result**

| | Before | After |
|---|---|---|
| Image size | not measurable locally for 3.24.1 (Docker daemon not running) | to be measured at build time: expect tens of MB (apt python3 + numpy + pandas + matplotlib + openpyxl + Pillow; nothing like the browser / LibreOffice layer) |
| Report data and charts | copied from the example, or left blank | produced by code that really ran in the sandbox |
| Chinese charts | could not be produced | Chinese titles / legends / minus signs render correctly; the build asserts no Glyph missing |
| Runtime memory | nothing while python isn't running | only while that task runs python (peak depends on data size; typical reports stay under 100MiB) |
| How Office files are generated | node (docx / pptxgenjs / exceljs) | unchanged |

**Lessons learned**
- **Disk and memory are two different things.** Adding a Python toolchain grows the image (slower pulls, some node disk), but **costs nothing in memory when it isn't running**; the few seconds it charts do use memory and CPU, so the cost exists only while it runs. Decide by "does it occupy anything when idle", not by "a bigger disk is bad".
- **One general image vs many images.** Dedicated images shrink size and attack surface, but each extra image adds another build / publish / pre-pull / debugging path and makes the mapping from task type to image more complicated. We keep one general image: the price is size, and what it buys is "every task runs in the same environment". Split it when size really becomes the bottleneck (image pulls timing out, nodes running out of disk).
- Never write something in a prompt that contradicts the image: one line saying "there is no python3" makes the agent abandon the correct approach, and that is harder to debug than the missing tool itself.
- Critical capabilities need build-time assertions: imports succeed, a chart really renders, no Glyph missing — any one of them failing must break the build instead of waiting to be discovered in production.

---

## 30. Homework solving turned into a Word file, and "I can't see the images" on follow-up (v3.24.3)

**Symptom**
- A user uploaded 4 homework photos and said "do the ticked ones, keep the steps short"; the chat model started a Word task.
- After canceling, the user said "no file, just write the answers"; the model replied "the images weren't uploaded, I can't see them".

**Investigation**
- The system prompt only said "don't build unless explicitly asked" and never said "solve problems / homework directly in chat"; "write" was read as "write a file". The image section also said "do what the image asks", pushing further toward build.
- The history did record the images' upload ids, but attachment resolution only handled the **current** message's attachments and explicitly skipped earlier images (only documents were carried over), so the second request contained no images at all.

**Root cause**
- An intent rule was missing: the line between "answer" and "produce a file" wasn't drawn.
- Context assembly only looked at the current message: multimodal content didn't carry forward through the conversation.

**Fix**
- System prompt: solving problems, homework, translation, summaries and explaining images are answered in chat (formulas in LaTeX, rendered by KaTeX); build only when the user explicitly asks for Word / document / file / PDF / spreadsheet / PPT / website.
- When the current message has no images, look through the **last 6 messages** for the most recent one with images and re-attach them (up to 4), via the same ownership check, signing and size limits, telling the model they come from an earlier message. If the current message has its own images, history images are not added.
- Changed in review: the window originally counted "the last 6 attachment messages", which could resurface images from 20 turns back; it now counts all messages.

**Result**

| | Before | After |
|---|---|---|
| Ask for answers to homework photos | Starts a Word task | Writes the steps in chat |
| Next follow-up | "Images weren't uploaded" | The previous message's images are re-attached (up to 4, about 4k tokens) |
| Tests | — | All 518 api tests pass (new tests for image carry-over, the window and intent rules) |

**Lessons**
- In multi-turn chat, decide explicitly how far non-text context (images, files) carries forward: none means amnesia, all means token blow-up; "most recent + window + count cap" is the compromise.
- Write intent rules as a contrast — when to answer and when to produce — or the model drifts to whichever side is unspecified.

---

## 31. One message times out and the whole worker dies with it (v3.24.4)

**Symptom**
- One task spent too long in "wait for sandbox capacity (up to 30 minutes) plus run", went past 30 minutes without an ack, and RabbitMQ closed the whole channel (`PRECONDITION_FAILED: delivery acknowledgement timed out`). Every unacked message on that channel was returned to the queue.
- The worker's `abortAll` treated "the channel died" as "everything is broken": the moment the channel errored, it aborted every task in flight and destroyed their sandboxes. So **one task timing out killed every task on that worker**, and users saw several unrelated tasks fail at the same instant.
- When the returned messages were redelivered, the new sandbox had the same name as the old one (`sbx-<taskId>`), and the old sandbox's late asynchronous destroy deleted the **new** sandbox too. The k8s events say it plainly: the new Pod was created and then `Killing` 4 seconds later.
- The fresh run had no idea its sandbox was gone. It spent a dozen minutes retrying exec and getting `exec connection failed: Received network error or non-101 status code` every time; the model read that as an ordinary command error and kept trying different commands.

**Investigation**
- Broker log: `PRECONDITION_FAILED - delivery acknowledgement timed out`, followed immediately by several more messages from the same channel being returned. `consumer_timeout` was the default 30 minutes — exactly the capacity-waiting limit, so a task burned the whole ack budget just queueing and then blew past it while running.
- Worker log: right after the channel error, `abortAll` fired, aborting every run in the process and destroying every sandbox. Several unrelated tasks failed in the same second — direct evidence of the collateral damage.
- The redelivery: the k8s events show the new `sbx-<taskId>` Pod created and killed 4 seconds later, deleted by the old attempt's asynchronous destroy — same name, no uid check, so it hit someone else's Pod.
- The fresh run: the agent's exec log held dozens of `Received network error or non-101 status code`, interleaved with write-file calls that still succeeded, so the model never realised the sandbox was gone and just kept cycling through commands.

**Root cause**

| Problem | Root cause |
|---|---|
| One timeout kills the whole worker | The outer safety net (the broker's ack timeout) was shorter than the inner budget (capacity waiting plus task duration), so killing at the deadline was inevitable — and the worker treated "channel lost" as "task stuck" |
| A disconnect killed tasks in flight | A disconnect and a stuck task are two different things, but both went through the same `abortAll`: the broker's disconnect semantics were deciding the sandbox's fate |
| The new sandbox was deleted by the old destroy | The sandbox name depended only on the task id, so a retried Pod had the same name as the previous one; `destroy()` had no uid precondition, so a late delete could hit another Pod |
| The agent spent a dozen minutes not knowing the sandbox was gone | exec connection failures were handed back to the model as ordinary tool errors, so the model never received the "sandbox lost" signal and could only retry |
| Multiple workers could take over the same task | Nothing recorded "this task is running here", and `tasks` had no heartbeat column |

**Fix**
1. **Raised the MQ ack timeout to 2 hours** (`rabbitmq.consumerTimeoutMs` in `charts/fcloud/values.yaml`, default `7200000`), used only as the last safety net. The comment states the rule: it must exceed the capacity-waiting limit plus the watchdog limit — 30 minutes of waiting plus 65 minutes of watchdog (15 × (1 + 2 fix rounds) + 20 minutes of headroom) = 95 minutes, and 2 hours comfortably covers that. The rabbitmq StatefulSet gained a configmap checksum annotation so a config change actually rolls out (otherwise `conf.d` is only read at startup and the new value never takes effect after an upgrade).
2. **A channel or connection loss no longer takes anything down with it**: running tasks are not aborted; the worker only stops taking new messages and reconnects. When a task finishes and its original delivery is dead (the channel is closed), it skips the ack and writes the final state anyway; the redelivered copy is swallowed by lifecycle's first step, "already terminal → ack and skip". **Only a real process exit (SIGTERM / graceful shutdown) aborts everything.**
3. **A redelivery doesn't redo the work**: if the task is already running in this process (`Map<taskId, run>` in memory), the new delivery is attached to that run instead of starting a second one, and ack'd when the run ends. **Cross-worker duplicates** are prevented by a `tasks.heartbeat_at` lease: updated every 30 seconds while running, and a redelivered `running` task may only be taken over when the heartbeat is more than 2 minutes stale.
4. **A per-task watchdog**: one timer per task; if a task runs past `maxDurationMs × (1 + fix-round limit) + 20 minutes` (2 fix rounds for ordinary task types, 1 for `slides`; 15 × 3 + 20 = 65 minutes by default), only that task is aborted and only its own sandbox is destroyed, then the normal failure / retry path applies (with an attempt to save a checkpoint first, and `resume` on the retry message). Other tasks are untouched.
   Two details matter: **the timer only starts once the sandbox exists** (up to 30 minutes of capacity waiting is not execution time, and counting it would kill tasks that are still queued), and **the watchdog uses its own abort signal** rather than the user-cancel controller — reusing it would record the task as "canceled" instead of failing / retrying it. The agent returns `stopReason='watchdog'` and the user sees "the task ran for too long and was stopped".
5. **Sandbox names carry the attempt**: `sbx-<taskId>-a<attempt>` (k8s names stay within 63 characters), and `destroy()` now passes `DeleteOptions.preconditions.uid` (the uid is recorded at creation), so a mismatched uid is never deleted. A late asynchronous destroy can no longer reach a newer sandbox.
6. **Sandbox loss is detected immediately**: when a k8s exec hits a connection failure (non-101 / network error), the driver checks the Pod once. Missing, terminating, or not `Running` → raise `SandboxLostError` instead of reporting an ordinary tool error. The agent loop ends the current run immediately, and lifecycle treats it as a retryable error and resumes from the latest S3 checkpoint (no sandbox means no point checkpointing inside it). Belt and braces: three consecutive exec connection failures for the same task also count as lost.
7. **A user stop checkpoints first**: on cancel, try to save one checkpoint (waiting at most 15 seconds; skip on timeout or failure) before destroying the sandbox, so "continue" picks up from the exact moment of the stop. To make that actually work, the checkpoint promise is kept in a variable and awaited before the final destroy (it has its own 15-second cap, so the sandbox is never held hostage), and the cancel watcher and the cleanup path share one `destroyOnce()` so a run destroys its sandbox exactly once.

**Result**

| | Before | After |
|---|---|---|
| Task isolation (does one timeout spread) | One ack timeout aborted every task on the worker and destroyed every sandbox | A disconnect aborts nothing; timeouts go to the per-task watchdog, which kills only that one task |
| What happens to a task on disconnect | Aborted the moment the channel dropped; work in progress lost | Keeps running; if the delivery died it skips the ack and still writes state, and the redelivery is absorbed by the terminal-state skip |
| Sandbox name collision | The redelivered task's sandbox reused `sbx-<taskId>`, and the old attempt's late destroy removed the new Pod 4 seconds after creation | `sbx-<taskId>-a<attempt>` plus a uid precondition: a mismatched uid is never deleted |
| Time to notice a lost sandbox | Dozens of minutes of `exec connection failed` while the agent still believed the sandbox existed | The first exec connection failure checks the Pod → `SandboxLostError` → run ends and resumes from the latest checkpoint (three consecutive failures also count) |
| Where "continue" resumes after a user stop | Up to 3 minutes lost (only the 3-minute periodic checkpoint) | Exactly the moment of the stop (cancel saves a checkpoint, waiting at most 15 seconds) |
| MQ ack timeout | Default 30 minutes, equal to the capacity-waiting limit, so any run blew past it | 2 hours (`consumerTimeoutMs` = 7200000), only as the last safety net |
| Cross-worker duplicates | No lease; whoever picked the message first won | `heartbeat_at` every 30 seconds; takeover only when it is 2 minutes stale, otherwise the delivery attaches to the local run and is ack'd at the end |

**Lessons learned**
- **An outer deadline must be longer than the inner one.** The MQ ack timeout is the outer layer; "capacity waiting plus task duration" is the inner one. If the outer layer is shorter it will inevitably kill work that would otherwise have succeeded. Check every safety-net timeout against the largest budget it is meant to protect.
- **A dropped connection and a stuck task are not the same failure.** A disconnect should only stop new work from being accepted and trigger a reconnect; it must not abort tasks that are running. Abort everything only when the process really is going away (SIGTERM / graceful shutdown).
- **MQ owns the worker, the worker owns the sandbox.** Don't let the broker's disconnect semantics decide whether a sandbox lives or dies. Each layer should own the lifecycle of its own resources; reusing one "abort everything" action across layers eventually causes collateral damage.
- **A timeout should kill only the task that timed out.** A watchdog counts per task rather than aborting globally, and together with a lease/heartbeat and attempt-scoped sandbox names plus uid preconditions, multiple workers, redeliveries and late asynchronous deletes stop stepping on each other.

---

## 33. Four holes in the heavy-work token gate (v3.24.5)

**Symptom**
- Sandbox memory is overcommitted: the limits of 14 sandboxes add up to 9 GB on a 4 GB machine. The heavy-work token gate (6 shares, weighted per kind) is what keeps everyone from hitting the memory peak at the same time.
- The gate had four holes, each visible in production:
  1. After 120 s without a token it "degraded" and ran anyway, so memory was pushed past the limit at peak.
  2. Time spent waiting for a token counted against the 15-minute task budget, so the heavy work hit its deadline before it started.
  3. When renewal failed it simply stopped renewing; 60 s later the lease was reclaimed while the heavy work kept running — the same memory got used twice.
  4. After a worker crash the sandbox kept rendering until the stale-sandbox reaper (30 min) deleted it.

**Investigation**
- Hole 1: `heavy-gate.ts` logged "token not acquired, running anyway" and returned `null`; `ops.ts` had a second layer that caught an `acquire` error and ran anyway. Together that is the back door.
- Hole 2: `loop.ts` computed `deadlineAt = startedAt + maxDurationMs` on the wall clock, while `withOp` waits for a token in the middle of the agent's work. There was no pause mechanism at all.
- Hole 3: `makeLease().schedule()` said "if renewal fails, stop scheduling — the token was reclaimed" while `fn` kept running. Heavy-work commands also had no `setsid`, so aborting only dropped the `kubectl exec` connection and the remote process lived on.
- Hole 4: `reapStale()` only looked at pod phase and age; pods carried no "created by which worker" marker.

**Root causes**
- "A token represents memory" was not taken seriously: it was treated as an optimisation, so failing to acquire or renew was shrugged off. The books (leases in Redis) and the reality (memory held by sandboxes) were accounted separately.
- Waiting and working shared the same time budget, and the waiting happened mid-task: the inner budget had no room for the outer queue.
- Aborting a heavy job only aborted the wait, not the process. That `kubectl exec` does not kill remote processes was never handled.
- Leftover resources were reaped by "how long has it been alive", not by "is anybody still looking after it".

**Fixes**
- **Hole 1: delete the back door**
  - Without a token the request queues; at `HEAVY_MAX_QUEUE_MS` (10 min default) it throws `HeavyBusyError` and **does not run**.
  - Storage errors are treated as "can't tell, so don't admit" and queue as well, no longer caught into a degrade.
  - lifecycle treats `HeavyBusyError` as retryable: checkpoint → `requeueTask` → `publishRetry({ attempt: n+1, resume: true })`; past the retry limit it writes failed with "server busy, progress saved, will retry shortly".
  - Rationale for 10 min: a task round is capped at 15 min, so 10 min of queueing still leaves about 5 min of real work.
- **Hole 2: a pausable clock**
  - New `queue/pause-clock.ts`: `pause()` / `resume()` / `pausedMs()` / `elapsedSince()`, re-entrant (counted), created per task.
  - lifecycle makes one and passes **the same instance** to `createOpsRecorder` and `runAgent` (no global variable: several tasks in one process would pollute each other).
  - `withOp` pauses around `acquire`; `runAgent`'s `deadlineAt`, the 40%/75% reminders and the per-task watchdog all use "effective elapsed = wall clock − paused".
  - With no clock passed, `pausedMs()` is always 0 and behaviour is identical to before.
- **Hole 3: renewals must reconcile with reality**
  - `makeLease` gains `renewOrLose()`: renewal fails → retry 3 times 2 s apart → re-acquire once with the same weight (no queueing) → still failing calls `onLost()`.
  - `withOp` aborts the step on `onLost`: new `sandbox/process-group.ts` starts heavy commands with `setsid`, writes the pgid to `/tmp/heavy-<opId>.pgid`, and aborts with `kill -TERM -<pgid>`, escalating to `kill -KILL` after 5 s. The pgid must validate as an integer > 1 (`kill -1` would kill everything in the sandbox).
  - The agent gets "server memory is busy, this step was aborted, please retry it shortly".
  - New alert rule g: a lease renewed continuously for longer than `HEAVY_HOLD_ALERT_MS` (15 min default) raises an alert carrying taskId / kind / held time.
- **Hole 4: reap by "is the owner still alive"**
  - Each worker generates a `workerId` at startup and writes two keys every 20 s: `worker:heartbeat:<id>` (60 s TTL) and `worker:lastbeat:<id>` (timestamp, 5 min TTL).
  - Sandbox pods get the label `fcloud.dev/worker=<workerId>`.
  - The reap loop adds one check: if a pod has the worker label and its owner heartbeat has been gone for longer than `WORKER_OWNER_GONE_MS` (2 min), delete the pod — **with a uid precondition**.
  - The original age-based rule stays as the last line of defence; pods without the label only use it.
  - A restart changes the workerId, so the old worker's sandboxes are treated as orphans and reclaimed early. Their tasks are redelivered and taken over in a new sandbox; that is expected.

**Results**

| | Before | After |
|---|---|---|
| Token not acquired | Ran anyway after 120 s (memory pushed past the limit) | Queues up to 10 min; past the limit throws `HeavyBusyError`, checkpoint and requeue (never runs) |
| Storage error | Caught and degraded | Treated as "can't tell", keeps queueing |
| Time spent waiting | Counted against the 15-minute budget | Pausable clock: deadline / reminders / watchdog all shift (3 min of queueing → 3 min later deadline) |
| Renewal failure | One log line; lease reclaimed after 60 s while the heavy work ran on | Retry 3 times → re-acquire → still failing: kill the process group and abort the step |
| Granularity of an abort | Drop the exec connection (remote process survives) | `setsid` process group, `kill -TERM` then `kill -KILL` after 5 s |
| Long holds | Invisible | Rule g alert (taskId / kind / held time) |
| Orphaned sandboxes after a crash | Wait for the 30-minute age threshold | Reclaimed once the owner heartbeat has been gone for 2 min (uid-preconditioned delete); old pods still use the age threshold |
| Tests | — | 5 new worker test files (33 cases) plus 8 updated assertions (degrade → never admit) |

**Lessons**
- **A back door makes the gate decorative**: as long as one path runs without a token, at peak everyone takes that path. A gate is worth something only when "no token means it does not run", not "it tries anyway".
- **Tokens represent memory, so the books and reality must match**: when a lease (the books) is reclaimed, the process in the sandbox (reality) must stop at the same time. One log line is not reconciliation: one share is gone from the books while reality still holds it — the same memory sold twice.
- **Processes must be truly killable**: `kubectl exec` disconnecting does not kill the remote process, so start a process group with `setsid` and kill the whole group by pgid. Abort has to reach the process, not just the wait.
- **Reclaim leftovers by "is the owner still alive"**, not by age: how long something has lived says nothing about whether anyone is looking after it. A heartbeat plus an owner label is the right basis for reaping.

## 34. Multi-turn chat image context orchestration & Prompt Cache prefix protection (v3.27.0)

**What happened**
v3.24.3 added "carry the previous image on follow-up", but only when the current turn had **no** images. As soon as a user sent Image A in Turn 1 (e.g. "here are the requirements") and Image B in Turn 2 (e.g. "here is the template, apply Turn 1 to this"), the guard "skip history if the current turn has uploads" dropped Image A completely.

**How I investigated**
1. Tracing `api/src/chat-turn-runner.ts` and `api/src/chat-attachments.ts` surfaced three gaps:
   - The trigger was too narrow: history lookup only ran when `(job.uploadIds?.length ?? 0) === 0`;
   - History lookup only checked the single most recent message with uploads, and truncated candidates *before* filtering out non-image attachments (PDF/DOCX), letting documents crowd out real images;
   - Leaving images inside earlier turns and later replacing them with placeholders when they age out mutates the conversation prefix and **invalidates the Prompt Cache (KV cache)** from the earliest mutated turn onward.
2. Using the new `scripts/eval/run.mjs` harness (v3.25.0), I added a leak-free test case `multi-turn-images-combine`:
   - Turn 1 uploads Image 1 (orange) and asks the model to reply **only** "收到" without describing its colour (preventing Turn 1 text from leaking the answer into Turn 2);
   - Turn 2 uploads Image 2 (teal/purple) and asks for the dominant colours of both images.
   - Running 3 repeats against live `v3.26.1` scored **0/3 (0%)** — all 3 runs failed with missing keyword `橙`, proving Image 1 was dropped.

**What I changed**
Design rule: **keep the history prefix strictly append-only (protect Prompt Cache), and attach active multi-turn images only on the latest user turn**.
1. **Append-only pure-text history prefix** (`api/src/chat-turn.ts`): fold historical `{type: 'uploads'}` rows into a fixed plain-text `ATTACHMENTS_ANCHOR` after the user message text (no filenames, rotating presigned URLs, or changing counts), so historical turns never mutate.
2. **Merge history + current images onto the latest turn** (`api/src/chat-turn-runner.ts`, `api/src/chat-attachments.ts`):
   - Remove the "skip history when current turn has uploads" guard;
   - Collect all upload candidates across the last 10 messages, **filter with `isChatImage` first, then apply the cap** so PDFs/docs never crowd out images;
   - Cap total attached images at 8 (current-turn images take priority; remaining slots fill from newest to oldest history images), ordered history-first then current-turn, with an explicit index note mapping each image to its turn.
3. **Align system prompt**: tell the model that attached images may include earlier turns (referenced as "the previous image"), while keeping dynamic image counts out of the system prompt.

**Result (live `before-3.26.1` vs `after-3.27.0`, repeat=3)**

| Metric | Before (`v3.26.1`) | After (`v3.27.0`) | Delta |
|---|---|---|---|
| `multi-turn-images-combine` pass rate | 0/3 (0.0%) | 3/3 (100.0%) | **+100.0 pp ✅** |
| Avg duration | 17s | 13s | **-4s ✅** |
| Regressions | — | 0 | None ✅ |

**Lessons**
- **Context orchestration must balance visibility and Prompt Cache hit rate**: mutating old turns to swap images for placeholders looks cheaper on paper but busts the KV-cache prefix. Keeping history as an immutable text anchor and mounting the sliding image window on the latest turn gives the model full multi-turn vision while preserving prefix caching.
- **Prevent text leakage in multimodal evals**: the first draft asked Turn 1 to describe Image 1's colour, letting the broken baseline pass 3/3 from text alone. Restricting Turn 1 to a two-character acknowledgement immediately exposed the real `0/3 → 3/3` signal.
- **Filter before truncating**: slicing a mixed attachment list before filtering for images lets PDFs/DOCX files silently evict earlier images.

## 35. Four real production pitfalls & sandbox egress hardening (v3.26.0 → v3.27.1)

Rolling out §31 (task isolation) and §33 (heavy-work token gate) and testing under real concurrency and rolling deployments surfaced four textbook cloud-native / distributed-systems bugs, all reproduced and fixed:

1. **Helm `7.2e+06` scientific-notation trap (v3.26.0, #113)**
   - **Pitfall**: Setting `consumerTimeoutMs: 7200000` in Helm `values.yaml` caused Go templates (which parse numbers as `float64`) to render `{consumer_timeout, 7.2e+06}` into RabbitMQ's `20-fcloud.conf`, crashing RabbitMQ on boot and hanging CI `install` for 12 minutes.
   - **Fix**: Pipe through `| int64` (`{{ .Values.rabbitmq.consumerTimeoutMs | int64 }}`) and lock with a unit test.

2. **Prepending shell `exec` to `cd ... && ...` broke `render_video` with `exit=127` (v3.26.1 P0 hotfix, #114)**
   - **Pitfall**: `wrapWithProcessGroup` wrapped heavy commands in `setsid` and prepended the shell keyword `exec`, turning `render_video`'s command into `exec cd /workspace/video && npx remotion render ...`. Because `cd` is a shell builtin rather than an executable, `render_video` failed in 320 ms (`exit=127`), forcing the agent to fall back to raw `exec` (bypassing heavy tokens and burning **818k–1.34M input tokens**). Because we only smoke-tested site tasks after deploy, this wasn't caught until a 3-concurrent video test ran.
   - **Fix**: Removed the redundant `exec ` (`kill -TERM -<pgid>` already kills the entire process group) and added a `cd ... && ...` regression test. Live video verification after hotfix: `render_video` **2/2 `exit=0`**, all heavy steps acquired tokens (`token_degraded=0`), input tokens dropped 73%–84% (**218k**), and wall time dropped from 705–796s to 575s.

3. **Rolling-update `lease-fresh` retry permanently dropped a live task (v3.27.1, #119)**
   - **Pitfall**: A user submitted a Word task at the exact second `v3.27.0` rolled out. The old worker wrote `status = 'running'` + fresh `heartbeat_at` and exited; RabbitMQ redelivered (`redelivered = true`) to the new worker. Seeing a fresh heartbeat (<90s), the new worker deferred the message to `fcloud.retry` (`x-retry-reason: lease-fresh`) and `ack`ed the original. **30s later, when `fcloud.retry` dead-lettered back to `fcloud.tasks`, RabbitMQ reset `redelivered = false`**. Because `lifecycle.ts` only checked `delivery.redelivered`, it fell through to normal `queued`-only claiming, saw `running`, and `ack`ed/dropped the task forever (`Thinking... 54m`).
   - **Fix**: Updated `takeover` to `delivery.redelivered || delivery.raw?.properties?.headers?.['x-retry-reason'] === 'lease-fresh'`, plus 2 regression tests (confirming ordinary non-redelivered duplicates are still skipped).

4. **Unrestricted sandbox egress ports (security hardening, #118)**
   - **Pitfall**: Both `k8s/02-sandbox-netpol.yaml` and `charts/fcloud/templates/sandbox.yaml` blocked private CIDRs and the host IP, but allowed `0.0.0.0/0` on **all ports** — enabling outbound SSH (22), SMTP (25/465/587), RDP (3389), DB scans, or arbitrary UDP floods.
   - **Fix**: Added explicit `ports: [TCP 80, TCP 443]` (keeping DNS 53) to both manifests, guarded by 12 structural sync tests, verified by Helm CI, and patched live k3s without touching the host-IP exclusion.

**Lessons**
- **Always pipe large Helm integers through `| int64`**: Go templates render >6-digit numbers in scientific notation (`7.2e+06`).
- **Read wrapper implementations in full, test compound shell commands (`cd &&`), and smoke-test the exact changed task type in prod**.
- **Dead-letter retry queues clear `redelivered`**: carry lease-takeover intent in an explicit AMQP header.
- **Enforce egress port allowlists in NetworkPolicy**: blocking private CIDRs protects yourself; locking public egress to `TCP 80/443` prevents abuse against third parties.

---

## 36. Agent evaluation rubric & tool efficiency results (v3.25.0 → v3.28.0)

**Evaluation harness & pass/fail rubric (`scripts/eval`, v3.25.0 #112)**
Built `scripts/eval/run.mjs` + `compare.mjs` (calling public APIs + `GET /api/tasks/:id/metrics`) so every tool/prompt change is backed by numbers:
- **Pass/Fail criteria**:
  1. **Build intent (`mustBuild` / `firstMustBuild`)**: must build when required, and must NOT trigger a task on pure Q&A or Turn-1 acknowledgement;
  2. **Terminal task status**: build cases must finish in `done` (`failed` / `canceled` / stuck `running` = fail);
  3. **Deliverable type (`deliverableType`)**: must match expected (`site` / `docx` / `pptx` / `xlsx`);
  4. **Keywords & verification**: reply/summary must contain expected keywords alongside recorded FinalCheck results.
- **Tracked metrics**: pass rate, wall time, average turns (`turns`), average tool calls (`toolCalls`), total tokens (`tokensIn + tokensOut`), and auto-continue rate.
- **3 pitfalls fixed while building the eval**:
  1. Concurrent `repeat` completion order flaked `run.test.mjs` in CI → `.sort()` result keys;
  2. `pptx-pitch` omitted the product name, legitimately triggering a clarifying question instead of building → specified a concrete product and unlocked real 6-slide PPTX runs;
  3. `multi-turn-images-combine` v1 asked Turn 1 to describe colors, leaking the answer via text → changed Turn 1 to reply only "收到", revealing the true `0/3 → 3/3` signal.

**v3.28.0 tool efficiency & visual baseline upgrades (#121–#124, #127, #128)**
1. **`exec` 32 KB head/tail preview + spill-to-disk + `grep_log` (#121)**: lowered cap from `200_000` to `32_768` chars (surrogate-pair safe, proportional dual-stream budget with 1,024-char floor), spilled full output to `/workspace/.fcloud/logs/cmd-<n>.log` (excluded from S3 source archives), and added `grep_log` (`^cmd-\d+$` traversal guard + 32 MB read cap).
2. **Structured FinalCheck fix prompt (#122)**: unified `VERIFY_CHECK_PRIORITY`, fixed per-item blocks (symptom, top-3 deduped errors, location clue, tool-specific action) within a 2,600-char budget.
3. **Prebundled MIT Phaser 3.90 + ZzFX + cheatsheet (#123)**: build-time MIT LICENSE assertion + 27/27 headless Chromium smoke test, plus concise game visual/juice rules (banning bare single-color `fillRect` sprites).
   - **CI pitfalls fixed**: under non-root `USER 10001`, Chromium needed a writable `/tmp` `HOME` & `--user-data-dir`; and nesting single quotes inside `docker run ... sh -c '... grep -q '"fails":0' ...'` stripped the double quotes, falsely failing a 27/27 passing smoke test.
4. **6 zero-CDN design token presets (`apply_design`, #124)** and a zero-behavior-change split of the 2,007-line `web/src/workbench/panels.tsx` into 11 sub-modules (#127).

**Result (live `baseline-3.27.0` vs `after-3.28.0`, repeat=1)**

| Case | Before (`v3.27.0`) | After (`v3.28.0`) | Observation |
|---|---|---|---|
| `game-2048` | 949s / 9 turns / 20 tools / 184k tok | **854s / 4 turns / 13 tools / 118k tok** | New Phaser sandbox + tool caps: **-56% turns, -35% tools, -36% total tokens** ✅ |
| `web-landing` | 312s / 7 turns / 114k tok | **219s / 9 turns / 136k tok** | **-30% wall time** ✅ |
| `pptx-pitch` | 7s (asked clarifying Q) | **331s / 13 turns / 199k tok (delivered 6-slide `.pptx`)** | Specifying product name unlocked real 6-slide PPTX + PDF verification ✅ |
| `game-snake` | 266s / 7 turns / 114k tok | 651s / 12 turns / 415k tok | Passed (richer Phaser 3.90 build, slightly more turns) |
| `docx-from-attachment` | 474s / 13 turns / 277k tok | 562s / 39 turns / 1,177k tok (passed) | Flagged high-turn trial-and-error variance for next trace-level optimization ⚠️ |

**Lessons**
- **Unit tests catch logic bugs; live evals catch turn/token regressions**: `repeat=1` already surfaced major wins and variance; use `repeat=3` on key comparisons to reduce noise.
- **Audit LICENSE files before bundling**: verifying licenses up front avoided Remotion (>3-person commercial limits), proprietary UI kits, and GPL/AGPL scanners, keeping the sandbox strictly MIT-gated at build time.

---

## 37. Tool "cognitive tax", reference-video vision wiring & K8s initContainer deploy pitfall (v3.28.0 → v3.29.1)

Live browser testing of v3.28.0 (game tooling) and v3.29.0 (reference-video replication #126 + domain-verified web security audit #125) surfaced four high-signal production lessons:

1. **Forcing a heavy game framework degraded visuals and added bugs (Phaser 3.90 anti-pattern)**
   - **Symptom**: A live Phaser 3.90 vertical shooter loaded `phaser.min.js` + `zzfx.min.js` cleanly with 0 console errors, yet looked like geometric stick-figures, stalled player bullets near `y≈970` (score stuck at `000000`), clipped its nebula backdrop to a rectangle, and overlapped the HUD — noticeably worse than earlier plain HTML5 Canvas 2D games.
   - **Root cause**: Plain Canvas 2D is the model's native dialect (radial gradients, `shadowBlur`, Bezier curves, transparent array state). Phaser 3 is designed to orchestrate pre-drawn PNG/sprite-sheet assets; its `Graphics` API is weaker than Canvas 2D for procedural drawing, and its Arcade physics pools carry hidden state-reset traps. Bundling an engine without sprite assets imposed pure "framework cognitive tax".
   - **Rule**: Good agent tools **reduce cognitive load or supply capabilities the model cannot hand-code** (e.g., stateless 1.2 KB ZzFX audio, CC0 sprite packs, ready-made design tokens) — never force a complex framework over a native API the model already masters.

2. **Uploading a reference `.mp4` left the worker without `view_image`, causing 4m blind coding (v3.29.0, #131)**
   - **Symptom**: A user uploaded a 42.2 MB reference `.mp4`. The chat agent (which cannot read video) hallucinated "dark sci-fi" into the brief; the worker ran `ffmpeg` into `/tmp/ref` on its own, then wrote `"I can't view images"`, stalled for 4m20s, and blind-coded a mismatched 75s blue video.
   - **Root cause**: `hasImageUpload()` only matched images, so `view_image` was never attached for video uploads, and `/tmp/ref` is outside `view_image`'s allowed paths.
   - **Fix**: Added `worker/src/video-style/prepare.ts` to auto-run `ffprobe` + a 3×3 26px-timestamped contact sheet into `/workspace/.fcloud/ref-videos/`, auto-enable `view_image`, inject exact metadata + sheet path into the prompt, and instruct chat never to guess reference video styles.
   - **Live result**: Re-running the same video, the agent called `view_image` in **838 ms**, identified the exact warm-brown + amber-gold flowing silk aesthetic, self-critiqued and re-baked its own silk background twice via `view_image`, and delivered a dramatic visual jump.

3. **CPU-only 30fps×40s (1,200 frames) rendering + black transition mask hitting 65% blank-frame check (v3.29.1)**
   - **Symptom**: Matching the reference's 30fps × 40s (1,200 frames) took ~20 min on CPU-only Chromium, and a full-black scene-transition mask landed right on the 65% verification frame (luma 2.5), triggering a costly full re-render.
   - **Fix**: Added explicit CPU-budget defaults in the reference-video prompt — **default to `24 fps` and `15–25 s` (360–600 frames across 4–6 punchy scenes)** unless the user requests longer/higher fps, and avoid full-black inter-scene masks.

4. **Updating only the main `api` container skipped `initContainer: migrate` and caused live 500s (v3.29.0)**
   - **Symptom**: After deploying `/security` (#125), live browser testing showed `127.0.0.1` properly rejected with HTTP 400, but listing/creating valid domains returned **HTTP 500**.
   - **Root cause**: `deployment/api` runs DB migrations in `initContainer: migrate`; running `kubectl set image deployment/api api=...` left `migrate` on the old image without `016_domain_auth.sql`.
   - **Fix**: Always update both `api` and `migrate` container images together. Immediately after syncing `migrate`, live browser verification of `/security` passed end-to-end (200 list / 400 private-IP reject / 201 DNS TXT token / 200 honest `dns_not_found` / 204 delete).

---

## Mapping to standard practice

| What I did here | What the industry calls it |
|---|---|
| Add monitoring before optimizing | Observability first / the USE method (Utilization, Saturation, Errors) |
| Per-second profiling to find the peaks | Profiling / capacity planning |
| Give heavy steps a memory-weighted share | Weighted semaphore / admission control |
| Queue instead of degrading when no token, checkpoint and requeue past the limit | Fail-closed admission / checkpoint and restore |
| Waiting for a share does not count against the task budget | Pausable clock / layered deadlines |
| Kill the process group when the share is reclaimed | Process groups and signal escalation (TERM→KILL) / reconciling books with reality |
| Reap leftovers by owner heartbeat | Lease and heartbeat / orphan detection |
| Low request, high limit | Resource overcommit (Kubernetes Burstable QoS) |
| Turn on the switch first, keep the quota, then load-test and scale | Progressive rollout |
| Queue on our side when an external API caps concurrency | Client-side throttling / distributed semaphore |
| Reserve a slot for chat that tasks can't use | Priority isolation / bulkhead pattern |
| After a rejection, wait and retry with waits that double each time | Exponential backoff with jitter |
| Hold a slot briefly after each call | Matching the server's accounting (a lease with a grace period) |
| Send extracted text and the original file | Redundant multimodal input (text plus image grounding) |
| A model reviewer reports only serious issues and never fails a task alone | Conservative LLM-as-judge thresholds with a human fallback |
| Look once at verification time, offer tools on demand, fix the page state before the screenshot | Human-in-the-loop review patterns / least-privilege tool access / deterministic evaluation inputs |
| Edit the original template in place, give images plus exact format, check content at verification | Inherit, don't regenerate / multimodal plus structured context / outcome-based checks |
| Long tasks: reminders at 40%/75% of the time budget, one rescue pass at the limit, checkpoints and a handoff note even on failure | Soft vs hard deadlines / checkpoint and restore / graceful degradation |
| Multi-file delivery: trace the data path to find where a list collapsed to its first item, cap per-file checks and queue each separately, add only optional fields | End-to-end data-path tracing / bounded fan-out / backward-compatible (additive) schema change |
| Turn hard-coded values into a values form, diff before adopting production, auto-publish images / chart / Release on version change | Infrastructure as Code / Helm packaging and OCI artifacts / adopt existing resources instead of recreating / immutable versioned artifacts and release automation |
| One shared limits constant and say what was skipped; keep the PDF verification already makes for the preview; teach the parser invisible structure like page breaks; run a real task down every path after release | Single source of truth / reuse intermediate artifacts / complete agent context (context engineering) / verify in production |
| Make edits a real back-end "replace" and handle linked data; debug CSS specificity; prerender the SPA plus robots / sitemap / structured data; deploy only when idle | Explicit domain operations / CSS specificity / static site generation (SSG) and technical SEO / drain before deploy |
| Model-request failures: back off and retry transient errors on the single request, stop and trip a site-wide breaker on quota / auth errors, let exactly one probe through when half-open, checkpoint before a retry | Retry at the finest grain / exponential backoff with jitter / retryable vs non-retryable error classification / circuit breaker (CLOSED-OPEN-HALF-OPEN) / distributed lock (SET NX) / fail-open / checkpoint and restore / backward-compatible message evolution |
| Sidebar status dots: return state from the API instead of inferring it from the open page; poll only while something runs; unread dots clear when viewed, and existing data starts as read | Single source of truth (server-owned state) / conditional polling / unread state and first-release data migration |
| Correct a model that used up its budget thinking with one line in the same conversation instead of re-running the task; benchmark twice to see the noise before tuning; time from a start point that never resets | Separate infrastructure failures from model behaviour (in-context correction) / repeated sampling in benchmarks (benchmark variance) / the right measurement origin (non-reset timestamps) |
| When unsure, ask the user a multiple-choice question: only in the chat before dispatching, options + type-your-own, and the answer is an ordinary message | Human-in-the-loop / clarifying questions / reuse existing channels and validate model output on the server |
| Verification clicks Start on games and presses keys for a few seconds before judging errors; run a new check on real failing and passing samples; ask for a minimal working version first | End-to-end smoke testing / validating true positives and false alarms / incremental delivery (walking skeleton) |
| Pull formulas out as placeholders before escaping, KaTeX with trust:false, swap back; load the heavy dependency on demand | Extending within an existing safety model (never widening the trust boundary) / code splitting and lazy loading |
| The agent bypassed the tool and hand-wrote XML → give the tool the capability (new tables / images) + a table-width threshold in verification; convert the same file with another LibreOffice version to tell "broken file" from "broken viewer" | Tool affordance for agents / defensive validation / environment parity when reproducing |
| Memory moved from "main model calls it in passing" to a dedicated parallel call, split by "did the user explicitly ask", with a fallback for replies ending in a colon | Separation of concerns / sidecar processing / graceful degradation |
| Adding a Python runtime to the sandbox: apt instead of pip, global font config plus a cache dir, build-time assertions on imports and Chinese rendering; removing prompt lines that contradicted the image | Reproducible runtime (PEP 668) / build-time assertions / prompt matching the environment / evaluating dependency size separately from runtime occupancy |
| Verification messages name the tool to use next, not how to hand-edit; a first version before half-time; a text-only reply to "continue" forces a tool call | Actionable errors / tool affordance / incremental delivery / checkpoint & restore in three layers / say-do consistency check |
| Answer homework in chat and build only on an explicit file request; re-attach the latest images on follow-up (window + count cap) | Contrastive intent rules / multimodal context carry-over (window + cap) / token budgeting |
| Make the outer safety net (MQ ack timeout) longer than the inner budget (capacity wait + per-task watchdog); a disconnect only stops accepting new messages; a per-task watchdog plus a `heartbeat_at` lease; sandbox names scoped by attempt with uid-preconditioned deletes | Layered deadlines (outer timeout > inner budget) / separating disconnects from failures (disconnect ≠ failure) / lease and heartbeat / per-task watchdog / conditional delete (compare-and-delete) |
| Keep historical turns as an immutable plain-text anchor and attach up to 8 recent + current images only on the latest turn; design leak-free multimodal evals before/after | Append-only Prompt Cache prefix stability / sliding multimodal window / leak-free before/after evaluation |
| Restrict sandbox public egress to TCP 80/443, preserve lease-takeover semantics across DLQ retries via custom AMQP headers, spill >32 KB tool logs to disk with `grep_log`, and gate bundled packages on MIT license checks | Least-privilege egress port allowlisting / DLQ header preservation / spill-to-disk tool output + on-demand grep / supply-chain license gate |
