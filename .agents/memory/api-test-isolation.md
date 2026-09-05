---
name: API test isolation
description: Test files that patch model providers, fetch, or environment variables need process-level isolation.
---

Keep API test bundles in separate processes when they mutate model-provider overrides, global fetch, or environment variables. Per-file queues serialize tests within a bundle, while process boundaries prevent unrelated bundles from racing over shared runtime state.

**Why:** Node test files can share process-global state even when their tests have independent queues, causing quota mocks and provider overrides to leak across research and orchestrator scenarios.

**How to apply:** When adding tests that patch provider or network globals, put them in the per-file test harness and preserve deterministic local fixtures; do not rely on an external model or live web source.