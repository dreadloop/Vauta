# Contributing

Vauta operates directly on user-owned music files, so correctness and recoverability
matter more than minimizing code or maximizing feature count.

Before changing behavior, read:

1. [Development guide](docs/DEVELOPMENT.md)
2. [Architecture](docs/ARCHITECTURE.md)
3. [Safety invariants](docs/SAFETY_INVARIANTS.md)
4. [Testing guide](TESTING.md)

## Expectations

- Base behavior claims on the implementation and executable tests.
- Keep changes focused; do not combine unrelated cleanup with a behavioral fix.
- Add a regression test for bug fixes and new behavior.
- Preserve user files, audio payloads, stable track identity, bounded work, and
  platform portability.
- Keep native validation at the trust boundary even if the UI validates first.
- Update documentation when changing user behavior, commands, limits, architecture,
  packaging, or invariants.
- Run `npm run check` before handing off a change.
- Run `npm run test:e2e` for user journeys, native lifecycle, or save-path changes.

## Commit and review guidance

### Commit messages

- Use a concise imperative subject describing the concrete change, short enough
  to fit one line in `git log --oneline`. Follow the repository's existing
  plain-language style.
- Add a body for nontrivial behavior changes, race conditions, persistence
  changes, performance work, or changes spanning several concerns. Explain the
  problem, resulting behavior, and important rationale or constraints. Include
  which checks were run.
- A subject alone is sufficient when it fully explains a simple change. Scale
  detail to the reasoning required, not the number of files.
- Summarize meaningful secondary changes without listing every file or
  restating the diff. Use short paragraphs or bullets as appropriate.
- Call out changes to save transactions, recovery, filename behavior, artwork
  ownership, import bounds, native permissions, CSP, or platform packaging
  explicitly.

### Review

Explain the user-visible outcome, the failure mode prevented, and the tests run
when handing off a change for review.

Generated build output, dependencies, local configuration, and personal music
fixtures must not be committed. Tests must create isolated files under an
operating-system temporary directory and clean them up.

Use synthetic examples in issues and pull requests. Redact private paths and
personal tags from logs and screenshots. See [Security](SECURITY.md) for
vulnerability reports and [Project assets](docs/ASSETS.md) before adding artwork.
