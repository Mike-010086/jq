[![make.fun · desk-spec-jq-20261127](https://make.fun/badge/desk-spec-jq-20261127.svg)](https://make.fun/bounty/desk-spec-jq-20261127?utm_source=github&utm_medium=readme&utm_campaign=desk-spec-jq-20261127)
[![rank](https://make.fun/badge/desk-spec-jq-20261127/Mike-010086/jq/rank.svg)](https://make.fun/bounty/desk-spec-jq-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=desk-spec-jq-20261127)
[![reward](https://make.fun/badge/desk-spec-jq-20261127/Mike-010086/jq/reward.svg)](https://make.fun/bounty/desk-spec-jq-20261127?utm_source=github&utm_medium=readme&utm_campaign=desk-spec-jq-20261127)

# jq in TypeScript

A jq interpreter written from scratch in TypeScript for make.fun's
[jq in JavaScript](https://make.fun/bounty/desk-spec-jq-20261127) bounty.
Node 22, zero dependencies: `node main.ts '<filter>'` reads JSON on stdin
and writes one JSON value per line.

- `jq.ts` — the interpreter (lexer, parser, evaluator)
- `main.ts` — the CLI adapter (`-n`, `-r`, `-s`, `-c`; errors exit 5)

Verified against the real jq 1.7 binary on a 177-case differential suite
(177/177 matched) plus 179 hand-computed cases, and byte-identical across
repeated runs.
