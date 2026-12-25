# Agent Guidelines

Bundle-specific rules for `@miorin/dsh-session-caesura`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, `plugins/AGENTS.md`, and `.agents/skills/`.

## Documentation and locales

- Read [DESIGN.md](DESIGN.md) before changing product behavior, and index implementation notes
  and verification records in [docs/README.md](docs/README.md).
- Screenshots are defined in `scripts/shots.mts`; refresh them with `npx @miorin/dsh-plugin-shots --write`.

## Structure and boundaries

- `src/client/index.tsx` owns the composer button and turn-tail card,
  and `src/lib/notes.ts` owns browser storage and draft operations.
  The Host entry is inert.
