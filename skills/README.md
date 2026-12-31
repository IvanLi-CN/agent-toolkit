# Public Skills Index

This directory contains only Skills that can be loaded from a standalone `agent-toolkit` checkout. The public boundary is recorded in [`PUBLIC_SKILLS.txt`](../PUBLIC_SKILLS.txt) and checked in CI; each listed Skill keeps its scripts, references, assets, and focused tests beside its `SKILL.md`.

Codex-specific workflow, native task, owner-facing evidence, and personal service integration Skills are intentionally kept in the consumer configuration repository. They are not public Skills and are not duplicated here.

Run the checks after adding, removing, or renaming a public Skill:

```bash
bun run bin/skills_index_check.ts
bun run bin/public_skill_boundary_check.ts
```

| Skill | Description | Path |
|---|---|---|
| `buzzer-audio-preview` | Render editable buzzer scores as MIDI and WAV previews. | [Skill source](buzzer-audio-preview/SKILL.md) |
| `code-review` | Run deterministic triage and cleanroom multi-layer code reviews on Git diffs. | [Skill source](code-review/SKILL.md) |
| `cvm-imagegen` | Run an explicit OpenAI-compatible image generation fallback through configured endpoints. | [Skill source](cvm-imagegen/SKILL.md) |
| `docs-no-revision-markers` | Write timeless documentation without document-level revision markers. | [Skill source](docs-no-revision-markers/SKILL.md) |
| `dst-dedicated-server` | Operate and troubleshoot a configured Don't Starve Together dedicated server. | [Skill source](dst-dedicated-server/SKILL.md) |
| `firmware-display-preview` | Reuse firmware rendering code to produce framebuffer and PNG previews. | [Skill source](firmware-display-preview/SKILL.md) |
| `git-troubleshoot` | Diagnose Git remote, authentication, and network failures, and apply default PR integration preferences. | [Skill source](git-troubleshoot/SKILL.md) |
| `git-sync` | Synchronize local Git branches and confirmed baselines safely. | [Skill source](git-sync/SKILL.md) |
| `linux-server-init` | Initialize and harden a Linux server through explicit configuration. | [Skill source](linux-server-init/SKILL.md) |
| `markdown-doc-style` | Keep Markdown and similar document source readable with single-line prose paragraphs and syntax-aware exceptions. | [Skill source](markdown-doc-style/SKILL.md) |
| `pre-code-gate` | Falsify zero-code paths, probe real-shape assumptions, and derive minimal baselines before coding. | [Skill source](pre-code-gate/SKILL.md) |
| `tavily-hikari-infra` | Inspect a configured Tavily Hikari primary/standby deployment read-only. | [Skill source](tavily-hikari-infra/SKILL.md) |

Third-party or consumer-local Skills are external dependencies and are not maintained or indexed here.
