---
name: Bing RSS query quality
description: Bing RSS can misinterpret long natural-language prompts and vary by locale; compact lexical queries plus explicit market/language produce usable results.
---

The web-search boundary must send Bing RSS a short lexical query rather than a truncated natural-language instruction, and should set an explicit market/language for stable localization. URLSearchParams encoding and the RSS field parser are not the source of unrelated domains when the raw feed already contains them.

**Why:** A real Samsung research request was truncated mid-sentence and Bing returned Squarespace/BambooHR/account-style pages directly in the RSS feed; changing only parsing would have hidden the cause.

**How to apply:** Keep query reduction deterministic and model-free, inspect the raw RSS when results are surprising, and reject obvious login/account/dashboard pages before a later fetch step.