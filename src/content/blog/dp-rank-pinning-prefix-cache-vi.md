---
title: "Pin DP rank để giữ prefix cache cho multi-turn agent trên SGLang"
description: "Round-robin mặc định trên SGLang DP chia hội thoại multi-turn agent sang nhiều GPU; pin request qua header X-Data-Parallel-Rank giúp giảm 52% uncached prompt token và 10% thời gian trung bình mỗi lần gọi LM."
tags:
  - sglang
  - llm-serving
  - prefix-caching
  - agents
topic: systems
thumbnail: ./dp-rank-pinning-prefix-cache/thumbnail.svg
author: Minh Thien Nguyen
pubDatetime: 2026-11-26
lang: vi
draft: false
---

Khi serve một multi-turn tool-calling agent trên nhiều GPU với native Data Parallelism (DP, ví dụ `--dp-size 2`), dễ có cảm giác rằng radix prefix cache của SGLang sẽ tự động gánh phần lớn chi phí prefill. Thực tế, cơ chế `round_robin` mặc định chia các turn của cùng một hội thoại sang nhiều GPU, khiến lượng uncached prefill ở cấu hình `--dp-size 2` gần như tăng gấp đôi. Kể cả khi bật thêm flag `--schedule-policy lpm`, cache hit rate vẫn khá thấp.

Giải pháp cho vấn đề này khá đơn giản: chỉ cần truyền thêm HTTP header `X-Data-Parallel-Rank` từ phía client để pin toàn bộ các turn của một câu hỏi về cùng một rank. Trong thử nghiệm A/B, thay đổi này giảm **52%** lượng uncached prompt token và **10%** thời gian trung bình mỗi lần gọi LM. Bài viết này phân tích nguyên nhân, cách triển khai kèm hai bước kiểm tra lúc khởi động, kết quả benchmark trên cả replay lẫn live agent, và một số giới hạn cần lưu ý.

## Mục lục

## 1. Vấn đề: bật prefix cache nhưng vẫn phải prefill lại quá nhiều

**Bài toán:** một hệ thống agent phân tích dữ liệu dùng mô hình 9B ([`MiMo-V2.6-Distill-Qwen-9B`](https://huggingface.co/XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B)) gọi tool SQL và Python qua nhiều turn để trả lời mỗi câu hỏi.

<figure>

![Luồng xử lý tổng quan của multi-turn QA agent gồm input, vòng lặp 5 tool và bước tổng hợp câu trả lời](./dp-rank-pinning-prefix-cache/agent-workflow.svg)

<figcaption><em>Luồng xử lý của agent: nhận ngữ cảnh doanh nghiệp (<code>rulebook</code>, <code>business_card</code>, <code>as_of_date</code>) cùng câu hỏi, lặp qua 5 tool (<code>sql</code>, <code>python</code>, <code>find_values</code>, <code>resolve_period</code>, <code>submit</code>) rồi tổng hợp bằng majority vote trên tối đa 3 rollout.</em></figcaption>
</figure>

Đặc thù của workload agent nằm ở tỷ lệ rất lệch giữa input và output. Trên tập 40 câu hỏi (935 request LM thực tế) dùng để benchmark serving, độ dài prompt có p50 là 11,972 token (p95: 19,678; max: 28,288), trong khi completion chỉ có p50 là 184 token (mean: 263). Prompt dài gấp khoảng 45 lần completion, và mỗi rollout của một câu hỏi thường cần khoảng 10 request LM liên tiếp (p95: 13). Mỗi turn mới giữ nguyên toàn bộ lịch sử hội thoại và chỉ nối thêm vài trăm token kết quả từ tool.

Với dạng request này, prefix cache (radix cache của SGLang) đáng lẽ phải gánh gần như toàn bộ chi phí prefill. Nhưng khi serve mô hình trên 2 GPU A100 80 GB PCIe với Data Parallelism (`--dp-size 2`, `--tp-size 1`), số liệu từ `/metrics` của SGLang cho thấy mỗi request vẫn phải prefill lại trung bình **1,264 uncached prompt token** (chiếm gần 10% tổng số prompt token), cao hơn nhiều so với lượng token thực sự được nối thêm sau mỗi turn.

## 2. Nguyên nhân: round-robin chia một hội thoại sang nhiều rank

Khi chạy nhiều DP rank, SGLang mặc định dùng `--load-balance-method round_robin`.[^1] Mỗi DP rank quản lý một vùng KV cache và radix cache hoàn toàn độc lập trên GPU của riêng nó.

Khi agent chạy tuần tự qua các turn của cùng một câu hỏi, `round_robin` đẩy các request liên tiếp luân phiên sang hai GPU:

<figure>

![So sánh round-robin mặc định và client rank pinning qua 4 turn của một multi-turn agent](./dp-rank-pinning-prefix-cache/round-robin-vs-pinning.svg)

<figcaption><em>Round-robin mặc định (A) làm miss toàn bộ prefix ở Turn 2 và phải prefill lại output của turn trước ở mọi turn sau; pin rank (B) giữ hội thoại trên một GPU nên mỗi turn chỉ prefill phần token mới thêm.</em></figcaption>
</figure>

Cách chia này kéo theo hai hệ quả trực tiếp. Thứ nhất, gần như mọi turn đều phải prefill lại phần output và tool call của turn trước do phần cache đó đang nằm trên GPU còn lại. Thứ hai, cả hai GPU đều lưu trùng lặp cùng một câu hỏi đang chạy, khiến dung lượng KV cache thực dùng giảm đi một nửa.

## 3. Vì sao bật `--schedule-policy lpm` không có tác dụng

Khi thấy cache hit rate thấp trên SGLang, giải pháp thường được nghĩ tới đầu tiên là bật flag `--schedule-policy lpm` (Longest Prefix Match). Tuy nhiên, flag này không mang lại tác dụng ở đây vì hai lý do.

Thứ nhất, `lpm` chỉ sắp xếp lại các request đang chờ trong queue _bên trong một rank_.[^2] Trong benchmark live agent (8 thread chạy song song trên 2 rank), thời gian chờ trong queue đo từ `queue_time_seconds_sum` chỉ nằm trong khoảng **0.5–2.5 ms** mỗi request. Với queue gần như luôn rỗng, cơ chế sắp xếp theo prefix không có gì để tối ưu.

Thứ hai, việc chọn GPU xử lý request diễn ra ở bước trước đó, ngay tại tầng DP controller. Tại thời điểm kiểm tra, SGLang 0.5.23 không có load-balancing policy dựa trên prefix cache giữa các DP rank, còn vLLM 0.33.0 cũng chỉ có `--scheduling-policy` ở mức `fcfs` hoặc `priority`.[^3]

## 4. Giải pháp: pin DP rank từ phía client

Phía server không có cách nào biết hai HTTP request gửi cách nhau vài giây thuộc cùng một lượt chạy agent, trong khi phía client lại nắm rõ điều này. Cả SGLang và vLLM đều hỗ trợ HTTP header `X-Data-Parallel-Rank` để route request thẳng vào rank được chỉ định, bỏ qua `round_robin` mặc định.[^4]

### Gắn header cho từng worker thread

Ví dụ dưới đây minh hoạ cách áp dụng cho một pipeline dùng [DSPy](https://github.com/stanfordnlp/dspy) 3.4.1. Với `dspy.LM`, có thể khởi tạo sẵn một danh sách client (mỗi client ứng với một rank `0..N-1`) và truyền header qua `extra_headers`:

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

Cách này không phụ thuộc vào DSPy. Với `openai.OpenAI` hay bất kỳ OpenAI-compatible client nào, chỉ cần truyền cùng header `X-Data-Parallel-Rank` ở mức client hoặc từng request.

Một chi tiết nhỏ cần lưu ý khi viết script benchmark: SGLang còn hỗ trợ field `routed_dp_rank` trong JSON body, nhưng vLLM bỏ qua field này. Với code chạy thật, nên dùng header `X-Data-Parallel-Rank` để tương thích với cả hai engine.

Khi dùng thread pool kích thước cố định (ví dụ 8 thread cho `--dp-size 2`), gán cho mỗi thread một `lane_index` riêng và pin theo `dp_rank = lane_index % dp_size`:

```python
dp_rank = lane_index % len(pinned_lms)
with dspy.context(lm=pinned_lms[dp_rank]):
    prediction = agent(question=question)
```

Cách pin theo lane đảm bảo toàn bộ các turn của một câu hỏi đi vào cùng một GPU, đồng thời luôn giữ đều 4 câu hỏi chạy song song trên mỗi rank ở mọi thời điểm (miễn là số thread chia hết cho `dp_size`).

### Hai bước kiểm tra khi đưa vào chạy thực tế

Khi tự chỉ định rank từ phía client, có hai lỗi cấu hình rất dễ bỏ sót: số rank khai báo ở client nhỏ hơn hoặc lớn hơn số rank thực tế của server.

1. **Cảnh báo GPU bị bỏ trống qua `/v1/loads`.** Nếu server chạy `--dp-size 4` mà client chỉ cấu hình 2 rank, 2 GPU còn lại sẽ không nhận bất kỳ request nào và cũng không báo lỗi. Trên SGLang, endpoint `/v1/loads` trả về một entry cho mỗi rank,[^5] nên có thể đọc độ dài mảng `loads` lúc khởi động để log cảnh báo ngay nếu lệch với cấu hình client.
2. **Gửi probe 1 token tới từng rank lúc khởi động.** Ngược lại, nếu client pin vào một rank không tồn tại trên server, mọi request gửi tới rank đó sẽ bị reject. Trong các pipeline agent chạy batch có cơ chế bắt lỗi, bỏ qua task lỗi hoặc trả về kết quả fallback, lỗi cấu hình này có thể âm thầm làm hỏng cả một đợt chạy lớn. Gửi trước một request `max_tokens=1` tới từng rank `0..N-1` lúc khởi động giúp chương trình fail fast ngay khi cấu hình sai:

```python
pinned_lms = []
for dp_rank in range(pin_dp_size):
    lm = make_lm(dp_rank=dp_rank)
    lm(messages=[{"role": "user", "content": "ping"}], max_tokens=1)
    pinned_lms.append(lm)
```

## 5. Kết quả benchmark

Tất cả các phép đo bên dưới chạy trên SGLang 0.5.23 với `--dp-size 2`, `--tp-size 1`, DFLASH speculative decoding, `--chunked-prefill-size 8192`, `--max-running-requests 32`, `--mamba-radix-cache-strategy extra_buffer`, và `--enable-metrics`, trên 2 GPU A100 80 GB PCIe.

Để đo chính xác cache hit rate thay vì ước lượng phía client, hai counter từ `/metrics` của SGLang được đọc trực tiếp trước và sau mỗi lần chạy:[^6]

$$
\text{cache\_hit} = 1 - \frac{\Delta(\texttt{uncached\_prompt\_tokens\_histogram\_sum})}{\Delta(\texttt{prompt\_tokens\_total})}
$$

Trước mỗi lần đo, bài benchmark flush toàn bộ prefix cache, chạy xen kẽ các cấu hình để tránh sai lệch do trạng thái hệ thống, và đối chiếu request counter của server khớp tuyệt đối với số request đã gửi nhằm đảm bảo không có traffic xen ngang.

### Thử nghiệm 1: Replay 935 request thực tế

Benchmark chạy lại đúng 935 request LM đã ghi từ 40 câu hỏi (tổng cộng 11,949,038 prompt token mỗi lần chạy) ở mức concurrency 8, mỗi cấu hình chạy 2 lần theo thứ tự xen kẽ `round_robin`, `question`, `lane`, `lane`, `question`, `round_robin`. Hai cách pin được so sánh gồm:

- `question`: pin theo `crc32(question_id) % 2`
- `lane`: pin theo `lane_index % 2` (giống cách chia theo thread ở trên)

<div class="table-scroll wide" tabindex="0">
  <table>
    <thead>
      <tr>
        <th>Cấu hình</th>
        <th align="center">Uncached prompt token (lần 1 / 2)</th>
        <th align="center">Cache hit (%)</th>
        <th align="center">Tổng thời gian (s)</th>
        <th align="center">Mean TTFT (ms)</th>
        <th align="center">p99 TTFT (ms)</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><code>round_robin</code> (mặc định)</td>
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

Pin rank giảm khoảng **44–45%** lượng uncached prompt token. Với `lane`, tổng thời gian chạy giảm **8%**, mean TTFT giảm **13%**, và p99 TTFT giảm từ khoảng 2.7 s xuống còn 1.8–2.2 s.

`lane` nhanh hơn `question` một chút ở cả hai lần chạy (-8% so với -5% tổng thời gian), dù lượng prompt token giữa hai rank lệch tương đương nhau ở cả hai cách (`question`: 6.43M so với 5.52M; `lane`: 5.67M so với 6.28M). Điểm khác biệt là `lane` luôn giữ cân bằng đúng 4 câu hỏi chạy đồng thời trên mỗi rank; tuy nhiên với 2 lần chạy, đây mới là tín hiệu ban đầu chứ chưa đủ số mẫu để kết luận chắc chắn.

### Thử nghiệm 2: Live agent A/B (40 câu hỏi × 3 seed)

Replay gửi lại các prompt đã ghi sẵn mà không chờ mô hình sinh xong turn trước, nên không phản ánh trọn vẹn việc agent tự đưa output của mình vào turn tiếp theo. Để kiểm chứng sát thực tế hơn, thử nghiệm A/B này chạy trực tiếp trên live agent với cùng 40 câu hỏi, 8 thread, tối đa 3 rollout (self-consistency) cho mỗi câu hỏi, lặp lại qua 3 seed (0, 1000, 2000) theo thứ tự xen kẽ `round_robin`, `pinned`, `pinned`, `round_robin`, `round_robin`, `pinned`.

<div class="table-scroll wide" tabindex="0">
  <table>
    <thead>
      <tr>
        <th>Chỉ số</th>
        <th align="center">Round-robin (seed 0 / 1000 / 2000)</th>
        <th align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          Pinned (seed 0 / 1000 / 2000)
        </th>
        <th align="center">Thay đổi trung bình</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td>Cache hit (%)</td>
        <td align="center">89.95 / 90.48 / 90.57</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          <strong>95.64 / 95.06 / 95.27</strong>
        </td>
        <td align="center">+5.0 điểm %</td>
      </tr>
      <tr>
        <td>Tỷ lệ uncached / tổng prompt token (%)</td>
        <td align="center">10.05 / 9.52 / 9.43</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          4.36 / 4.94 / 4.73
        </td>
        <td align="center"><strong>-52%</strong></td>
      </tr>
      <tr>
        <td>Uncached prompt token / request</td>
        <td align="center">1,335 / 1,209 / 1,248</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          563 / 646 / 612
        </td>
        <td align="center"><strong>-52%</strong></td>
      </tr>
      <tr>
        <td>Thời gian LM trung bình / request (s)</td>
        <td align="center">2.558 / 2.540 / 2.452</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          2.138 / 2.456 / 2.192
        </td>
        <td align="center"><strong>-10%</strong></td>
      </tr>
      <tr>
        <td>Thời gian trung bình / câu hỏi (s)</td>
        <td align="center">54.6 / 55.5 / 56.9</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          46.3 / 53.3 / 46.0
        </td>
        <td align="center">-13%</td>
      </tr>
      <tr>
        <td>Tổng wall time (s)</td>
        <td align="center">326.8 / 315.5 / 307.7</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          273.7 / 313.9 / 282.4
        </td>
        <td align="center">-8%</td>
      </tr>
      <tr>
        <td>Tổng số request LM</td>
        <td align="center">823 / 838 / 891</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          828 / 835 / 804
        </td>
        <td align="center">-3%</td>
      </tr>
      <tr>
        <td>Tổng output token (k)</td>
        <td align="center">225 / 219 / 234</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          199 / 281 / 215
        </td>
        <td align="center">+3%</td>
      </tr>
      <tr>
        <td>Điểm đánh giá (Penalized Accuracy)</td>
        <td align="center">0.475 / 0.600 / 0.575</td>
        <td align="center" style="background: light-dark(#f1f1ed, #1f2025)">
          0.500 / 0.475 / 0.600
        </td>
        <td align="center">-0.025</td>
      </tr>
    </tbody>
  </table>
</div>

Hiệu quả cache rất ổn định: ở cả 3 seed, lượng uncached prompt token giảm **48–57%** (trung bình **52%**), lớn hơn mức 44–45% ở bài replay. Cache hit rate trên từng rank tăng từ 89.7–90.9% lên 94.9–95.7%, ngay cả ở seed 1000 nơi lượng prompt token giữa hai rank lệch nhau khá rõ (6.02M so với 4.94M).

Khi đánh giá thời gian chạy thực tế, cần tách riêng biến động do sampling. Ở seed 1000, lượt chạy pinned ngẫu nhiên sinh nhiều hơn 29% số output token (281k so với 219k), khiến tổng wall time gần như giữ nguyên (313.9 s so với 315.5 s). Vì thế, **thời gian LM trung bình mỗi request (-10%)** là chỉ số ổn định nhất để theo dõi, còn mức giảm tổng wall time (-8%) hay thời gian trung bình mỗi câu hỏi (-13%) phản ánh đồng thời cả lợi ích từ cache lẫn chênh lệch độ dài output.

## 6. Một số giới hạn và lưu ý khi triển khai

Khi áp dụng kết quả trên vào các hệ thống khác, cần lưu ý ba điểm sau:

- **Chưa có bằng chứng cho thấy accuracy bị ảnh hưởng.** Trên 120 cặp câu hỏi khớp theo seed, cấu hình pinned đạt điểm cao hơn ở 13 cặp và thấp hơn ở 17 cặp; tính theo thang Penalized Accuracy (+1 đúng, 0 bỏ qua, -1 sai), tổng chênh lệch là -3 điểm trên 120 cặp (tương đương -0.025). Ngay giữa hai seed `round_robin` với nhau cũng đã lệch 6–8 câu hỏi, nên mức chênh này nằm trong sampling noise. Một câu hỏi kỹ thuật vẫn còn bỏ ngỏ là `MiMo-V2.6-Distill-Qwen-9B` dùng kiến trúc lai Mamba (`--mamba-radix-cache-strategy extra_buffer`), và hiện chưa có phép đo tách biệt để xác định xem việc tái sử dụng Mamba state từ prefix cache có cho ra kết quả giống hệt về mặt số học so với prefill mới hay không.
- **Chưa có số liệu benchmark trên vLLM.** Dù vLLM hỗ trợ cùng header `X-Data-Parallel-Rank`, toàn bộ kết quả trong bài đều đo trên SGLang 0.5.23.
- **Tác động rõ rệt hơn trên GPU ít VRAM.** Trên A100 80 GB với DFLASH (`--mem-fraction-static 0.875`), mỗi GPU vẫn còn khoảng 16 GB KV cache (tương đương ~527k token), đủ rộng để không xảy ra eviction. Nhưng trên GPU 32 GB như RTX 5090, cùng cấu hình ước tính chỉ còn khoảng 6 GB KV cache (~200k token). Chỉ riêng 8 hội thoại dài 12k–20k token đã gần chạm ngưỡng này. Khi đó, `round_robin` buộc cả hai GPU phải lưu trùng prefix của cùng một câu hỏi sẽ khiến cache bị evict sớm hơn, nên pin rank giúp giảm cả thời gian prefill lẫn áp lực eviction lên KV cache.

---

Mã nguồn đầy đủ của agent, script replay và toàn bộ báo cáo benchmark cho các số liệu trong bài (từ hệ thống dự thi Zalo AI Challenge 2026, track DataMate) có thể xem tại repository [minhnguyent546/cotu-at-zalo-ai-challenge-2026-datamate](https://github.com/minhnguyent546/cotu-at-zalo-ai-challenge-2026-datamate).

[^1]: Trong [Server Arguments](https://docs.sglang.io/docs/advanced_features/server_arguments) của SGLang, `--load-balance-method` có giá trị mặc định là `auto`. Trong [`serving_hook.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/arg_groups/serving_hook.py) (`handle_load_balance_method`), `auto` được resolve thành `round_robin` cho chế độ serving thông thường không tách prefill–decode (PD) (cũng như PD decode), sau đó `DataParallelController` điều phối qua `round_robin_scheduler` ([`data_parallel_controller.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/managers/data_parallel_controller.py)). Các option sẵn có khác (`total_requests`, `total_tokens`, `follow_bootstrap_room`) chia tải theo số lượng hoặc PD room chứ không theo prefix cache; muốn route theo prefix cache giữa các rank cần dùng gateway ngoài như [`sgl-router`](https://docs.sglang.ai/docs/advanced_features/sgl_model_gateway).

[^2]: Mỗi DP rank chạy `Scheduler` và waiting queue riêng; `--schedule-policy lpm` chỉ sắp xếp lại các request trong queue của rank đó ([`schedule_policy.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/managers/schedule_policy.py)).

[^3]: Xem [Engine Arguments](https://docs.vllm.ai/en/stable/configuration/engine_args) của vLLM (`--scheduling-policy` chỉ nhận `fcfs` hoặc `priority`). Routing theo prefix cache giữa nhiều rank thường do một router bên ngoài đảm nhiệm thay vì DP controller nội bộ của engine.

[^4]: SGLang ánh xạ `X-Data-Parallel-Rank` sang `routed_dp_rank` và kiểm tra qua `maybe_external_dp_rank_routing` trước khi chạy load-balancing policy ([`data_parallel_controller.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/managers/data_parallel_controller.py#L865-L882)). Tầng OpenAI serving của vLLM cũng đọc cùng header này (`X-data-parallel-rank`, không phân biệt hoa thường) để route request vào đúng DP rank ([vLLM docs](https://docs.vllm.ai/en/stable/features/kv_offloading_usage); [vllm#64801](https://github.com/vllm-project/vllm/issues/64801)).

[^5]: `GET /v1/loads` trả về danh sách `loads` gồm trạng thái tải của từng DP rank với một entry cho mỗi rank ([`v1_loads.py`](https://github.com/sgl-project/sglang/blob/v0.5.23/python/sglang/srt/entrypoints/v1_loads.py)).

[^6]: Xem [SGLang Production Metrics](https://docs.sglang.io/docs/references/production_metrics). Lấy hiệu hai counter cộng dồn cho tỷ lệ token chính xác trên toàn bộ lượt chạy, trong khi gauge `sglang:cache_hit_rate` chỉ phản ánh cửa sổ trượt gần nhất.
