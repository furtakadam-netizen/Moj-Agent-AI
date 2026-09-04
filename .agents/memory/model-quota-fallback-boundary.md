---
name: Model quota fallback boundary
description: Permanent model-provider quota errors must not be recorded as failures of an already planned web tool.
---

Model-decision actions use the deterministic fallback when the model provider reports an exhausted quota. Tool execution remains responsible for its own result and Evidence; when only final synthesis fails, persist a tool-only partial result and expose it to the user.

**Why:** A provider quota error before the tool call was previously persisted as `web.search` failure, hiding that no web request had started.

**How to apply:** Keep the fallback and partial-result construction limited to their respective paths. When diagnosing a task, inspect the tool step, action, and Evidence independently from `final.synthesis`; never add model-derived claims to the partial response.