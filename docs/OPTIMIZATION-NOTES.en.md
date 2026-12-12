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

**Results**
- Not measured yet: 6 tasks running at once (1 video, 3 websites, 1 slide deck, 1 Word doc), checking `heavy_wait` queueing time, OOMs, memory pressure and total duration.

**Next steps**
- Load-test at 6, 8 and 10 concurrent tasks. Acceptance criteria:
  - no OOM kills
  - memory pressure (PSI) below 1%
  - swap not growing
  - p95 wait for a heavy-work token below 30 s
  - task duration no more than 10% worse
- If those hold, lower the sandbox memory request to 64 MiB and raise the pod quota to 10.

---

## Mapping to standard practice

| What I did here | What the industry calls it |
|---|---|
| Add monitoring before optimizing | Observability first / the USE method (Utilization, Saturation, Errors) |
| Per-second profiling to find the peaks | Profiling / capacity planning |
| Give heavy steps a memory-weighted share | Weighted semaphore / admission control |
| Run anyway when no token is available | Graceful degradation |
| Low request, high limit | Resource overcommit (Kubernetes Burstable QoS) |
| Turn on the switch first, keep the quota, then load-test and scale | Progressive rollout |
