---
title: CoTu-StructIF
summary: >
  Post-trained Qwen3.5-2B with RLVR using verifiable schema and format
  rewards for JSON/YAML structured output and instruction following on a
  6,540-prompt multi-task mix. Raised IFStruct to 61.2% (+28.2 pp), strict
  JSONSchemaBench to 76.2% (+33.4 pp), and IFEval to 75.6% (+8.9 pp) vs. base
  Qwen3.5-2B on 14 benchmarks, beating Qwen3.5-4B on strict JSONSchemaBench
  (67.8%) while preserving capabilities on general benchmarks like GPQA Diamond,
  MMLU-Pro, and GSM-Plus.
stack:
  - RLVR
  - Post-training
  - TRL
  - Evaluation
aliases:
  - GRPO
  - Qwen3.5-2B
  - structured output
  - instruction following
  - JSON
  - YAML
links:
  - label: Hugging Face
    url: https://huggingface.co/collections/cotulabs/structif-v1
order: 1
featured: true
---
