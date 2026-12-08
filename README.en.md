# dsh-skillgarden

A DeepSeek Harness plugin: **when a task only worked after switching routes (A failed, B succeeded), fold that lesson into the matching topic skill — and ask you before writing.**

Skills here are growing topic knowledge bases, not per-task snapshots. "How to watch video from platform X" accumulates entries instead of spawning a new skill each time.

- Trigger: a tool failure followed by a success from a *different* tool. No failure-counter heuristics.
- Three gates: required template (hard facts + symptoms), merge check (old facts cannot silently disappear), credential scan (tokens / passwords / private addresses are refused).
- Cap: 30 topics; warn at 24, hard block at 30. Removal goes to a trash directory.
- Blocklist per topic in the settings card.

MIT licensed.
