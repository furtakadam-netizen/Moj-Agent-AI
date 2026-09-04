---
name: Model quota fallback boundary
description: Permanent model-provider quota errors must not be recorded as failures of an already planned web tool.
---

Model-decision actions use the deterministic fallback when the model provider reports an exhausted quota. Tool execution remains responsible for its own result and Evidence; later synthesis failures must be recorded separately.

**Why:** A provider quota error before the tool call was previously persisted as `web.search` failure, hiding that no web request had started.

**How to apply:** Keep this fallback limited to the model-decision path. When diagnosing a task, inspect the tool step, action, and Evidence independently from `final.synthesis`.