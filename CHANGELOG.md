# Changelog

This file tracks notable changes to slop-check in the [Keep a
Changelog](https://keepachangelog.com/en/1.1.0/) format.

## [Unreleased]

### Added

- A workflow adds the author of each merged pull request to the README contributors list, once.
- `debug-leftover` flags Rust `dbg!`, Ruby `binding.pry`, `binding.irb` and `byebug`, and PHP
  `var_dump`, `dd` and `dump`, each only in its own language
  ([#28](https://github.com/tisankanj/slop-check/pull/28), [@Tejaa11](https://github.com/Tejaa11)).
- `CHANGELOG.md` records every release ([#29](https://github.com/tisankanj/slop-check/pull/29),
  [@chenxiaokeng666-prog](https://github.com/chenxiaokeng666-prog)).
- A GitHub release workflow runs the tests on Node.js 26, publishes stable releases to npm with
  provenance, and advances the `v1` tag after publishing.

### Changed

- The README links to the Action's GitHub Marketplace listing, updates contributor credits, and
  invites readers to star the repository.
- The README explains how to run slop-check, documents supported languages and language-specific
  rules, and answers common questions.

### Fixed

- The CLI rejects a base ref supplied with `--staged` or `--all` and exits with code 2
  ([#27](https://github.com/tisankanj/slop-check/pull/27),
  [@rishav-raj-genx](https://github.com/rishav-raj-genx)).
- The GitHub Action handles the `comment` input case-insensitively, so `false`, `False`, and `FALSE` all disable pull request comments.
- Tests remove their temporary repositories during teardown
  ([#26](https://github.com/tisankanj/slop-check/pull/26),
  [@chenxiaokeng666-prog](https://github.com/chenxiaokeng666-prog)).

## [1.2.0] - 2026-12-06

### Added

- Added a pre-commit hook. Use `rev: v1.2.0` in `.pre-commit-config.yaml`
  ([#20](https://github.com/tisankanj/slop-check/pull/20),
  [@Prakash-codeMaker](https://github.com/Prakash-codeMaker)).

### Fixed

- The GitHub Action follows GitHub's pagination links to find its report on pull requests with more
  than 100 comments ([#6](https://github.com/tisankanj/slop-check/pull/6),
  [@flipcyde101](https://github.com/flipcyde101)).
- The Action updates only its own marked comment, preserving comments that quote the report
  ([#19](https://github.com/tisankanj/slop-check/pull/19),
  [@flipcyde101](https://github.com/flipcyde101)).
- The Action limits each GitHub API request to ten seconds
  ([#18](https://github.com/tisankanj/slop-check/pull/18), [@kr-subh](https://github.com/kr-subh)).
- Unexpected CLI failures keep their stack trace and exit with code 2
  ([#17](https://github.com/tisankanj/slop-check/pull/17),
  [@haseemajaz](https://github.com/haseemajaz)).

Workflows using `tisankanj/slop-check@v1` picked up this release automatically.

## [1.1.0] - 2026-11-30

### Added

- `empty-catch` detects empty `if err != nil` blocks in Go and leaves error returns and blocks with
  `else` alone ([#5](https://github.com/tisankanj/slop-check/pull/5)).
- `empty-catch` detects empty Ruby `rescue` blocks that omit the exception class or catch
  `StandardError` or `Exception`. Specific exception classes, rescues with comments, and inline
  `rescue nil` stay quiet ([#7](https://github.com/tisankanj/slop-check/pull/7)).
- The GitHub Action annotates up to ten findings per step on the pull request diff, starting with
  the highest weights. Set `annotations: false` to turn off annotations
  ([#8](https://github.com/tisankanj/slop-check/pull/8)).

Workflows using `tisankanj/slop-check@v1` picked up this release automatically.

Thanks to [@flipcyde101](https://github.com/flipcyde101), the project's first outside contributor,
for all three changes.

## [1.0.0] - 2026-11-19

### Added

- Released the `slop-check` CLI to scan lines added by a branch for AI leftovers and score the
  change from 0 to 100. The first release had 14 rules, with 12 enabled by default, tuned against
  Express, Requests, Cobra, and Ky.
- Added a GitHub Action that writes a job summary, keeps one pull request comment up to date, and
  can fail the check when the score exceeds `max-score`.
- Included `--all` and `--staged` scan modes, `--json` and `--badge` output, `.slopcheckrc.json`
  configuration, and `slop-check-ignore` comments.
- Published the dependency-free CLI as `@tisankan/slop-check` for Node.js 20 or later.

[Unreleased]: https://github.com/tisankanj/slop-check/compare/v1.2.0...main
[1.2.0]: https://github.com/tisankanj/slop-check/releases/tag/v1.2.0
[1.1.0]: https://github.com/tisankanj/slop-check/releases/tag/v1.1.0
[1.0.0]: https://github.com/tisankanj/slop-check/releases/tag/v1.0.0
