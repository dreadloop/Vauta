# Contributing

Vauta is a personal project. I build it for my own use and share it in case it's
useful to you. I read issues, but I may not reply to or act on all of them.

## Before you open anything

Search open and closed issues and pull requests first. If yours is already
there, add any new details to it instead of opening another.

If I've already turned an idea down, please don't request it again or send a
pull request for it. If something has changed since then, comment on the
original issue. I close duplicates.

## Bugs

Open an issue and include:

- the Vauta and operating system versions;
- the steps that reproduce the problem;
- what you expected and what happened; and
- the audio format, if the problem involves a file.

Issues are public. Don't attach your own music, and remove private paths and
personal tags from logs and screenshots. Report security problems privately, as
described in [SECURITY.md](SECURITY.md).

## Ideas

Open an issue that describes the problem you want solved, not only the feature.
I turn down ideas that feel out of scope or add unnecessary complexity. Vauta is
MIT-licensed, so you're welcome to fork it.

## Code

Open an issue before you write code, except for fixes. I may close other pull
requests that we haven't discussed.

Vauta is written with AI, and AI-written contributions are welcome. It edits
people's music files, so read the [safety invariants](docs/SAFETY_INVARIANTS.md)
before you change how it reads, saves, or renames them. Test your change in the
app with files you made for testing, and say what you checked. Setup is in the
[development guide](docs/DEVELOPMENT.md), tests are in the
[testing guide](TESTING.md), and the project's rules are in [AGENTS.md](AGENTS.md).
