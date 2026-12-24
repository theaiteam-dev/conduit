# Auto-merge rules: conduit

An automated merge check reads this file from the base branch of each pull request opened by an
agent. It runs in shadow mode: it reports "would merge" or "would hand it to a maintainer" and
merges nothing.

Only documentation can pass. Every merge to main builds and pushes the `conduit-engine:main` and
`conduit-triage:main` images, and the issue triage workflow in this repository runs the
`conduit-triage:main` image with a token that can write to issues and pull requests. A code change
is therefore live as soon as those images are built. A merge that changes the version in
`package.json` also tags a release and publishes the versioned engine image.

The engine image contains a copy of `docs/`, but nothing in the engine runs from it.

## What "would merge" requires

- `tests`, `blackbox`, `docs` and `OKtoMerge / Review` each concluded `success` on the PR head. All
  four run on every PR to main. `neutral` and `skipped` do not count as success.
- At most 200 changed lines and 8 files.
- Every file is in `allow_paths` and none is in `deny_paths`. `.github/**` and agent instruction
  files are always denied.
- No dependency change, no test change that removes or loosens a check, and a `Refs #n` to an issue
  labelled `agent`.

`Build engine image` and `run_as tests in the engine image` are left out because they run only on
PRs that touch the image or the source.

A docs change that needs a new signature in `drift.lock` goes to a maintainer, because that file
records who last checked the prose against the code.

In the paths below, `{a,b}` matches either name, `*` stops at `/` and `**` crosses directories.

```yaml
max_changed_lines: 200  # small enough to read in one sitting
max_changed_files: 8  # keeps a verdict to one focused change
required_checks:
  - "tests"  # typecheck, unit tests and the mutation check
  - "blackbox"  # end-to-end tests of the CLI
  - "docs"  # documentation freshness against the code it describes
  - "OKtoMerge / Review"  # review check; passes only when it concludes success
allow_paths:
  - "docs/**"  # guides and reference pages, except the ones denied below
  - "README.md"  # root readme
deny_paths:
  - ".github/**"  # CI and release workflows; the check also denies these on its own
  - "docs/{harness-containment,deployment-hardening,git-subcommand-policy,ingress-listener}.md"  # security guidance operators follow
  - "docs/releasing.md"  # release steps
  - "src/**"  # the engine, including the sandbox, permission gates, listener and triage writer
  - "native/**"  # the Landlock write-confinement helper
  - "triage/**"  # flow and prompts that run on real issues with a write token
  - "examples/**"  # flows and prompts, copied into the engine image
  - "fixtures/**"  # flows and skills the tests load
  - "scripts/**"  # release tooling and checks that run outside the sandbox
  - ".githooks/**"  # runs on contributors' machines
  - "**/Dockerfile*"  # image builds
  - ".dockerignore"  # keeps secrets and local state out of the images
  - "docker-compose*.yml"  # operator and development stacks
  - "CHANGELOG.md"  # becomes the release notes
  - "SPEC.md"  # states what the engine must do
  - "SECURITY.md"  # security policy
  - "drift.lock"  # who last checked which document against the code
  - "**/prompts/**"  # text that steers a model at run time
  - "**/SKILL.md"  # agent skills
  - "**/.env*"  # environment files and secrets
  - "**/CLAUDE*.md"  # agent instructions
  - "**/AGENTS*.md"  # nested agent instructions
  - "**/.claude/**"  # agent settings at any depth
  - "ateam.config.json"  # commands that agents run
  - "AUTO_MERGE.md"  # a PR must not loosen the rules it is judged by
deny_kinds:
  - new_or_bumped_dependency  # any package.json or lockfile change
  - test_deleted_skipped_or_loosened  # deleted test, added skip/only, or fewer assertion lines
  - expected_value_edited  # a removed or edited assertion line in a test file
  - route_action_added_or_changed  # default pattern; the listener is in src/, which is denied above
  - missing_issue_reference  # PR body must say Refs #n to an issue labelled agent
```
