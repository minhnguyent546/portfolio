---
title: "Pinning DP Ranks for Multi-Turn Agent Prefix Caching in SGLang"
description: "Default round-robin routing in data-parallel SGLang splits multi-turn agent conversations across GPUs; pinning requests with X-Data-Parallel-Rank cuts uncached prompt tokens by 52% and mean LM call time by 10%."
tags:
  - sglang
  - llm-serving
  - prefix-caching
  - agents
topic: systems
thumbnail: ./dp-rank-pinning-prefix-cache/thumbnail.svg
author: Minh Thien Nguyen
pubDatetime: 2026-11-26
lang: en
translationOf: dp-rank-pinning-prefix-cache-vi
draft: false
---

When serving a multi-turn tool-calling agent across multiple GPUs with native data parallelism (DP, e.g., `--dp-size 2`), you might expect SGLang's radix prefix cache to take care of most of the prefill cost automatically. Instead, the default `round_robin` routing spreads a conversation's turns across GPUs, which at `--dp-size 2` roughly doubles uncached prefill tokens. Even with `--schedule-policy lpm` turned on, the cache hit rate stays quite low.

The fix is simple: send the `X-Data-Parallel-Rank` HTTP header from the client to pin every turn of a question to the same rank. In A/B tests, pinning cut uncached prompt tokens by **52%** and mean time per LM call by **10%**. This post covers why round-robin breaks prefix caching, how to wire up rank pinning with two startup checks, replay and live-agent benchmarks, and a few caveats.

## Table of contents

## 1. The problem: prefix caching is on, but prefill is still too high

**Setup:** a data-analysis agent using a 9B model ([`MiMo-V2.6-Distill-Qwen-9B`](https://huggingface.co/XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B)) that calls SQL and Python tools over multiple turns to answer each question.

<figure>

![High-level workflow of the multi-turn QA agent showing inputs, the 5-tool loop, and answer aggregation](./dp-rank-pinning-prefix-cache/agent-workflow.svg)

<figcaption><em>Agent workflow: takes business context (<code>rulebook</code>, <code>business_card</code>, <code>as_of_date</code>) and the question, loops through 5 tools (<code>sql</code>, <code>python</code>, <code>find_values</code>, <code>resolve_period</code>, <code>submit</code>), then picks the answer by majority vote across up to 3 rollouts.</em></figcaption>
</figure>

This agent workload has a heavily skewed input-to-output ratio. Across the 40 questions (935 real LM requests) used for serving benchmarks, prompt length has a p50 of 11,972 tokens (p95: 19,678; max: 28,288), while completions have a p50 of 184 tokens (mean: 263). Prompts are roughly 45× longer than completions, and each rollout of a question usually takes about 10 consecutive LM calls (p95: 13). Every new turn keeps the full conversation history and appends only a few hundred tokens of tool output.

For requests like these, prefix caching (SGLang's radix cache) should cover almost all of the prefill cost. Instead, when serving the model on 2× A100 80 GB PCIe GPUs with data parallelism (`--dp-size 2`, `--tp-size 1`), SGLang's `/metrics` showed that each request still prefilled an average of **1,264 uncached prompt tokens** (nearly 10% of all prompt tokens), much more than what each turn actually adds.

## 2. Root cause: round-robin splits a conversation across ranks

With multiple DP ranks, SGLang defaults to `--load-balance-method round_robin`.[^1] Each DP rank manages an independent KV cache and radix cache on its GPU.

As the agent steps through the turns of a question, `round_robin` alternates consecutive requests between the two GPUs:

<figure>

![Comparison of default round-robin routing and client rank pinning across 4 turns of a multi-turn agent](./dp-rank-pinning-prefix-cache/round-robin-vs-pinning.svg)

<figcaption><em>Default round-robin (A) misses the entire prefix on Turn 2 and re-prefills the previous turn's output on every turn after that; rank pinning (B) keeps the conversation on one GPU so each turn prefills only the new tokens.</em></figcaption>
</figure>

This has two direct effects. First, almost every turn has to re-prefill the previous turn's output and tool calls because they are cached on the other GPU. Second, both GPUs end up storing copies of the same active question, which cuts usable KV cache capacity in half.

## 3. Why `--schedule-policy lpm` does not help

When cache hit rate is low on SGLang, the first thing people usually try is `--schedule-policy lpm` (Longest Prefix Match). It does not help here for two reasons.

First, `lpm` only reorders waiting requests _within a single rank_.[^2] In the live-agent benchmark (8 threads running concurrently across 2 ranks), queue wait time from `queue_time_seconds_sum` was only **0.5–2.5 ms** per request. With the queue nearly empty, prefix reordering has nothing to optimize.

Second, the GPU is picked earlier, at the DP controller. At the time of testing, SGLang 0.5.23 had no prefix-cache-aware load-balancing policy across DP ranks, and vLLM 0.33.0 only offered `fcfs` or `priority` for `--scheduling-policy`.[^3]

## 4. Solution: pin the DP rank from the client

The server cannot tell that two HTTP requests sent a few seconds apart belong to the same agent run, while the client already knows. Both SGLang and vLLM accept the `X-Data-Parallel-Rank` HTTP header to route a request straight to the specified rank instead of using `round_robin`.[^4]

### Setting the header per worker thread

Here is how to do this in a [DSPy](https://github.com/stanfordnlp/dspy) 3.4.1 pipeline. With `dspy.LM`, create a list of clients upfront (one per rank `0..N-1`) and pass the header in `extra_headers`:

```python
def make_lm(dp_rank: int | None = None) -> dspy.LM:
    extra_headers = {"X-Data-Parallel-Rank": str(dp_rank)} if dp_rank is not None else {}
    return dspy.LM(
        model=MODEL_NAME,
        api_base=API_BASE,
        api_key=API_KEY,
        extra_headers=extra_headers,
    )
```

Nothing here depends on DSPy. With `openai.OpenAI` or any other OpenAI-compatible client, pass the same `X-Data-Parallel-Rank` header on the client or on each request.

One small detail for benchmark scripts: SGLang also accepts a `routed_dp_rank` field in the JSON body, but vLLM ignores it. For production code, stick with the `X-Data-Parallel-Rank` header so it works on both engines.

With a fixed-size thread pool (say, 8 threads for `--dp-size 2`), assign each thread a `lane_index` and pin it with `dp_rank = lane_index % dp_size`:

```python
dp_rank = lane_index % len(pinned_lms)
with dspy.context(lm=pinned_lms[dp_rank]):
    prediction = agent(question=question)
```

Pinning by lane sends all turns of a question to the same GPU while keeping 4 questions running on each rank at all times (as long as the number of threads is divisible by `dp_size`).

### Two checks for production

When the client picks ranks itself, two configuration mistakes are easy to miss: setting fewer ranks or more ranks on the client than the server actually runs.

1. **Warn on idle GPUs via `/v1/loads`.** If the server runs `--dp-size 4` and the client only configures 2 ranks, the other 2 GPUs sit idle with no error. On SGLang, `/v1/loads` returns one entry per rank,[^5] so you can check the length of `loads` at startup and log a warning right away if it does not match the client configuration.
2. **Send a 1-token probe to each rank at startup.** On the other hand, if the client pins to a rank that does not exist on the server, every request to that rank gets rejected. In batch agent pipelines that catch errors, skip failed tasks, or fall back to default answers, this mismatch can quietly ruin a large run. Sending a `max_tokens=1` request to each rank `0..N-1` at startup lets the run fail fast when misconfigured:

```python
pinned_lms = []
for dp_rank in range(pin_dp_size):
    lm = make_lm(dp_rank=dp_rank)
    lm(messages=[{"role": "user", "content": "ping"}], max_tokens=1)
    pinned_lms.append(lm)
```

## 5. Benchmark results

All numbers below were measured on SGLang 0.5.23 with `--dp-size 2`, `--tp-size 1`, DFLASH speculative decoding, `--chunked-prefill-size 8192`, `--max-running-requests 32`, `--mamba-radix-cache-strategy extra_buffer`, and `--enable-metrics`, on 2× A100 80 GB PCIe GPUs.

To get the exact cache hit rate rather than a client-side estimate, I read two counters directly from SGLang's `/metrics` before and after each run:[^6]

$$
\text{cache\_hit} = 1 - \frac{\Delta(\texttt{uncached\_prompt\_tokens\_histogram\_sum})}{\Delta(\texttt{prompt\_tokens\_total})}
$$

Before each run, I flushed the full prefix cache, interleaved the configurations to avoid bias from system state, and verified that the server's request counter matched the benchmark request count exactly so no outside traffic slipped in.

### Experiment 1: Replaying 935 real requests

This benchmark replays the exact 935 LM requests recorded from 40 questions (11,949,038 prompt tokens per run) at concurrency 8. Each configuration ran twice in interleaved order: `round_robin`, `question`, `lane`, `lane`, `question`, `round_robin`. I compared two ways of pinning:

- `question`: pin by `crc32(question_id) % 2`
- `lane`: pin by `lane_index % 2` (same thread mapping as above)

<div class="table-scroll wide" tabindex="0">
  <table>
    <thead>
      <tr>
        <th>Configuration</th>
        <th align="center">Uncached prompt tokens (run 1 / 2)</th>
        <th align="center">Cache hit (%)</th>
        <th align="center">Total time (s)</th>
        <th align="center">Mean TTFT (ms)</th>
        <th align="center">p99 TTFT (ms)</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><code>round_robin</code> (default)</td>
        <td align="center">1,331,367 / 1,341,901</td>
        <td align="center">88.9 / 88.8</td>
        <td align="center">323.2 / 326.7</td>
        <td align="center">783 / 785</td>
        <td align="center">2,853 / 2,540</td>
      </tr>
      <tr>
        <td><code>question</code></td>
        <td align="center">755,575 / 749,718</td>
        <td align="center">93.7 / 93.7</td>
        <td align="center">304.1 / 310.4</td>
        <td align="center">700 / 735</td>
        <td align="center">2,039 / 1,913</td>
      </tr>
      <tr style="background: light-dark(#f1f1ed, #1f2025)">
        <td><code>lane</code></td>
        <td align="center">725,205 / 740,254</td>
        <td align="center"><strong>93.9 / 93.8</strong></td>
        <td align="center">297.5 / 299.3</td>
        <td align="center">683 / 684</td>
        <td align="center">1,748 / 2,161</td>
      </tr>
    </tbody>
  </table>
</div>

Rank pinning cut uncached prompt tokens by about **44–45%**. With `lane`, total time dropped **8%**, mean TTFT dropped **13%**, and p99 TTFT dropped from roughly 2.7 s to 1.8–2.2 s.

`lane` was slightly faster than `question` on both runs (-8% vs. -5% total time), even though the prompt-token split across ranks was about as uneven in both cases (`question`: 6.43M vs. 5.52M; `lane`: 5.67M vs. 6.28M). The difference is that `lane` keeps 4 questions active on each rank at all times, though 2 runs are only an early signal and too small a sample to be conclusive.

### Experiment 2: Live-agent A/B test (40 questions × 3 seeds)

Replay sends pre-recorded prompts without waiting for the model to finish generating the previous turn, so it does not fully capture an agent feeding its own output into the next turn. To measure the live loop, I ran an A/B test directly on the agent with the same 40 questions, 8 threads, and up to 3 self-consistency rollouts per question across 3 seeds (0, 1000, 2000), interleaved as `round_robin`, `pinned`, `pinned`, `round_robin`, `round_robin`, `pinned`.

<div class="table-scroll wide" tabindex="0">
  <table>
    <thead>
      <tr>
        <th>Metric</th>
        <th align="center">Round-robin (seed 0 / 1000 / 2000)</th>
        <th align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          Pinned (seed 0 / 1000 / 2000)
        </th>
        <th align="center">Average change</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Cache hit (%)</td>
        <td align="center">89.95 / 90.48 / 90.57</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          <strong>95.64 / 95.06 / 95.27</strong>
        </td>
        <td align="center">+5.0 pp</td>
      </tr>
      <tr>
        <td>Uncached / total prompt tokens (%)</td>
        <td align="center">10.05 / 9.52 / 9.43</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          4.36 / 4.94 / 4.73
        </td>
        <td align="center"><strong>-52%</strong></td>
      </tr>
      <tr>
        <td>Uncached prompt tokens / request</td>
        <td align="center">1,335 / 1,209 / 1,248</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          563 / 646 / 612
        </td>
        <td align="center"><strong>-52%</strong></td>
      </tr>
      <tr>
        <td>Mean LM time / request (s)</td>
        <td align="center">2.558 / 2.540 / 2.452</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          2.138 / 2.456 / 2.192
        </td>
        <td align="center"><strong>-10%</strong></td>
      </tr>
      <tr>
        <td>Mean time / question (s)</td>
        <td align="center">54.6 / 55.5 / 56.9</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          46.3 / 53.3 / 46.0
        </td>
        <td align="center">-13%</td>
      </tr>
      <tr>
        <td>Total wall time (s)</td>
        <td align="center">326.8 / 315.5 / 307.7</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          273.7 / 313.9 / 282.4
        </td>
        <td align="center">-8%</td>
      </tr>
      <tr>
        <td>Total LM requests</td>
        <td align="center">823 / 838 / 891</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          828 / 835 / 804
        </td>
        <td align="center">-3%</td>
      </tr>
      <tr>
        <td>Total output tokens (k)</td>
        <td align="center">225 / 219 / 234</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          199 / 281 / 215
        </td>
        <td align="center">+3%</td>
      </tr>
      <tr>
        <td>Evaluation score (Penalized Accuracy)</td>
        <td align="center">0.475 / 0.600 / 0.575</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          0.500 / 0.475 / 0.600
        </td>
        <td align="center">-0.025</td>
      </tr>
    </tbody>
  </table>
</div>

The cache gain held steady across all 3 seeds: uncached prompt tokens dropped **48–57%** (**52%** on average), larger than the 44–45% drop on replay. Per-rank cache hit rate rose from 89.7–90.9% to 94.9–95.7%, even on seed 1000 where prompt tokens skewed heavily toward one rank (6.02M vs. 4.94M).

For wall-clock time, you have to separate out sampling variance. On seed 1000, the pinned run happened to generate 29% more output tokens (281k vs. 219k), so total wall time barely moved (313.9 s vs. 315.5 s). That makes **mean LM time per request (-10%)** the cleanest number to track; total wall time (-8%) and mean time per question (-13%) mix the cache gain with differences in output length.

## 6. Limitations and deployment notes

Three things to note before applying these numbers to other setups:

- **No evidence that accuracy is affected.** Across 120 seed-matched question pairs, pinning scored higher on 13 pairs and lower on 17; on the Penalized Accuracy scale (+1 correct, 0 abstain, -1 wrong), the net difference is -3 points over 120 pairs (-0.025). Two `round_robin` seeds alone already differ by 6–8 questions, so this is within sampling noise. One open question: `MiMo-V2.6-Distill-Qwen-9B` uses a hybrid Mamba architecture (`--mamba-radix-cache-strategy extra_buffer`), and I have not run an isolated check to see whether reusing cached Mamba states gives numerically identical results to a fresh prefill.
- **No vLLM benchmarks yet.** Although vLLM supports the same `X-Data-Parallel-Rank` header, all numbers here were measured on SGLang 0.5.23.
- **Larger effect on lower-VRAM GPUs.** On an A100 80 GB with DFLASH (`--mem-fraction-static 0.875`), each GPU still has around 16 GB of KV cache (~527k tokens), plenty of room to avoid eviction. On a 32 GB GPU like an RTX 5090, the same setup leaves an estimated 6 GB of KV cache (~200k tokens). Eight active conversations of 12k–20k tokens each already approach that limit. At that point, having `round_robin` cache duplicate prefixes on both GPUs triggers earlier evictions, so rank pinning reduces both prefill time and KV cache eviction pressure.

---

The full agent code, replay script, and benchmark reports behind these numbers (from the Zalo AI Challenge 2026, DataMate track) are in [minhnguyent546/cotu-at-zalo-ai-challenge-2026-datamate](https://github.com/minhnguyent546/cotu-at-zalo-ai-challenge-2026-datamate).

[^1]: In SGLang's [Server Arguments](https://docs.sglang.io/docs/advanced_features/server_arguments), `--load-balance-method` defaults to `auto`. In [`serving_hook.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/arg_groups/serving_hook.py) (`handle_load_balance_method`), `auto` resolves to `round_robin` for standard serving without prefill–decode (PD) disaggregation (and for PD decode), and `DataParallelController` then dispatches via `round_robin_scheduler` ([`data_parallel_controller.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/managers/data_parallel_controller.py)). The other built-in options (`total_requests`, `total_tokens`, `follow_bootstrap_room`) balance by load or PD room rather than prefix cache locality; cross-rank cache-aware routing requires an external gateway such as [`sgl-router`](https://docs.sglang.ai/docs/advanced_features/sgl_model_gateway).

[^2]: Each DP rank runs its own `Scheduler` and waiting queue; `--schedule-policy lpm` only reorders requests inside that rank's queue ([`schedule_policy.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/managers/schedule_policy.py)).

[^3]: See vLLM's [Engine Arguments](https://docs.vllm.ai/en/stable/configuration/engine_args) (`--scheduling-policy` accepts `fcfs` or `priority`). Cross-rank prefix-aware routing is typically handled by an external router rather than the engine's internal DP controller.

[^4]: SGLang maps `X-Data-Parallel-Rank` to `routed_dp_rank`, which `maybe_external_dp_rank_routing` honors before running the load-balancing policy ([`data_parallel_controller.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/managers/data_parallel_controller.py#L865-L882)). vLLM's OpenAI serving layer reads the same header (`X-data-parallel-rank`, case-insensitive) to pin requests to a DP rank ([vLLM docs](https://docs.vllm.ai/en/stable/features/kv_offloading_usage); [vllm#64801](https://github.com/vllm-project/vllm/issues/64801)).

[^5]: `GET /v1/loads` returns per-rank load stats in a `loads` list with one entry per DP rank ([`v1_loads.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/entrypoints/v1_loads.py)).

[^6]: See [SGLang Production Metrics](https://docs.sglang.io/docs/references/production_metrics). Taking the delta of cumulative counters gives the exact token ratio over the whole run, whereas the `sglang:cache_hit_rate` gauge only reflects a recent rolling window.
