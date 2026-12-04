# Issue tracker: GitHub

Issues and specs for this repo live in the GitHub repository `mailwmj/Lumina-E`.
Use the `gh` CLI with `--repo mailwmj/Lumina-E` for all operations. Do not rely on
automatic remote inference; this checkout may use a local mirror or renamed remote.

Local active task progress, blockers, and carried-over review suggestions live in
[tracker.md](tracker.md).

## Conventions

- **Create an issue**: `gh issue create --repo mailwmj/Lumina-E --title "..." --body "..."`
- **Read an issue**: `gh issue view <number> --repo mailwmj/Lumina-E --comments`
- **List issues**: `gh issue list --repo mailwmj/Lumina-E --state open`
- **Comment on an issue**: `gh issue comment <number> --repo mailwmj/Lumina-E --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --repo mailwmj/Lumina-E --add-label "..."` / `--remove-label "..."`
- **Close an issue**: `gh issue close <number> --repo mailwmj/Lumina-E --comment "..."`

## Pull requests as a triage surface

PRs are not a triage request surface for this repo.

## Wayfinding operations

When a wayfinding flow is used, create the map and child issues in `mailwmj/Lumina-E`.
Use GitHub's native issue dependencies when available; otherwise record `Blocked by: #<n>`
at the top of each child issue.
