# dsh-skillgarden

A DeepSeek Harness plugin: **when a task only worked after switching routes (A failed, B succeeded), fold that lesson into the matching topic skill — and ask you before writing.**

Skills here are growing topic knowledge bases, not per-task snapshots. "How to watch video from platform X" accumulates entries instead of spawning a new skill each time.

- Trigger: a tool failure followed by a success from a *different* tool. No failure-counter heuristics. The nudge names the objects too (`bash(git clone …) → read(README.md)`), so the model can tell whether both calls were really about the same thing.
- Four gates: **confirm before writing** (`userConfirmed:true` is required — without it the write is refused and you get the question to ask), required template (hard facts + steps), merge check (old facts cannot silently disappear; each fact carries an auto-assigned id so rewording does not count as deletion), credential scan (tokens / passwords / URLs with embedded credentials are refused; private addresses and loopback ports are only warned about).
- Cap: 30 topics by default (`cap`/`warn` in `config.json`); warn at 20, hard block at 30. Removal goes to a trash directory.
- Blocklist per topic in the settings card.

MIT licensed.
