# Team Freeze Guard

`team-freeze-guard` enforces per-team code freezes on GitHub pull requests.

When a pull request's author belongs to a configured frozen GitHub team, the pull request must satisfy every configured bypass mechanism: it must carry at least one of the configured bypass labels (when `bypass-labels` is set), and its title must match the configured `bypass-title-pattern` (when set). Otherwise, the action fails with `Your team is frozen`, and a required GitHub ruleset check prevents the pull request from being merged.

The action uses [DataDog/dd-octo-sts-action](https://github.com/DataDog/dd-octo-sts-action) internally to obtain a short-lived GitHub token with organization membership permissions. It does not require a personal access token or a GitHub App private key in the consuming repository. This GitHub Action does not contain any other mechanism for obtaining this membership permission, which means it is meant to work only on DataDog's org repositories.

Optionally, with `frozen-teams-source: ci-checks`, the list of frozen teams is not maintained in the consuming repository but read on every run from the code freeze automation of [DataDog/ci-checks](https://github.com/DataDog/ci-checks/blob/main/docs/code-freeze.md) (see [Reading the frozen teams from DataDog/ci-checks](#reading-the-frozen-teams-from-datadogci-checks)).

## How it works

For every relevant pull request event, the action evaluates this rule:

```mermaid
flowchart TD
    A["Is any team frozen?"] -->|No| PASS1["Pass"]
    A -->|Yes| L["Bypass label present?<br/>(satisfied if bypass-labels is not configured)"]
    L -->|No| NOBYPASS["A configured bypass<br/>condition is not satisfied"]
    L -->|Yes| T["PR title matches bypass-title-pattern?<br/>(satisfied if bypass-title-pattern is not configured)"]
    T -->|No| NOBYPASS
    T -->|Yes| PASS2["Pass<br/>(every configured bypass condition satisfied)"]
    NOBYPASS --> C["Is a participant member of a frozen team?"]
    C -->|No| PASS3["Pass"]
    C -->|Yes| FAIL["Fail"]
```

The only participant checked is the pull request author (`pull_request.user.login`). Commit committers, commit authors, and `Co-authored-by:` trailers are not checked — see [`docs/limitations.md`](docs/limitations.md) for the tradeoffs this implies.


## Workflow configuration

The workflow uses `pull_request_target` rather than `pull_request` because it needs a trusted OIDC identity and correct permissions even for pull requests from forks, which `pull_request` cannot provide. Do not change the trigger to `pull_request`.

Create `.github/workflows/team-freeze-guard.yml`:

```yaml
name: Team freeze guard

on:
  pull_request_target:
    types:
      - opened
      - reopened
      - synchronize
      - labeled
      - unlabeled
      - ready_for_review
      - edited
    # These events warm the team-membership cache instead of evaluating a pull
    # request; see "## Caching team membership" below.
  push:
    branches:
      - main  # default branch
    paths:
      - .github/workflows/team-freeze-guard.yml
  schedule:
    - cron: '*/30 * * * *'  # if team composition changes
  workflow_dispatch:  # force cache update

concurrency:
  # Serializes push/schedule/workflow_dispatch warm-up runs against each other so a
  # slower run can never finish after a faster one and overwrite its fresher cache
  # entry with a stale one. Each pull_request_target run gets its own group by PR
  # number so PR evaluations are never queued behind cache warm-ups or each other.
  group: >-
    ${{ contains(fromJSON('["push","schedule","workflow_dispatch"]'), github.event_name)
        && 'team-freeze-guard-cache-warmup'
        || format('team-freeze-guard-pr-{0}', github.event.pull_request.number) }}
  cancel-in-progress: false

jobs:
  team-freeze-guard:
    name: Team freeze guard
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      actions: write  # for team membership cache

    steps:
      - uses: DataDog/team-freeze-guard@<full-commit-sha>
        with: 
          bypass-labels: |
            ci-remediation
          frozen-teams: |
            @DataDog/apm-sdk
            @DataDog/profiling
```

Pin `team-freeze-guard` to a full commit SHA, and track new releases explicitly (for example with Dependabot's `github-actions` ecosystem) rather than floating a tag or branch, so upgrades are a reviewed, deliberate change.

Team names must be GitHub team slugs, not display names. For example, configure `@DataDog/apm-sdk`, not `@DataDog/APM SDK` or `apm-sdk`.

`frozen-teams` is a newline-delimited list, one `@org/team-slug` per line, as shown above. Blank lines are ignored. Every team must belong to the same GitHub organization as the repository; a team from another organization is rejected as a configuration error, since the Octo STS token is scoped to a single organization.

`bypass-labels` is also a newline-delimited list, one label name per line. A pull request needs only one of the configured labels to satisfy this mechanism; matching is case-sensitive, so a configured label must match the pull request's label exactly.

`bypass-title-pattern` is a single regular expression (JavaScript `RegExp` syntax), tested against the pull request's title with `.test()`. Leave it empty (the default) to disable this mechanism.

When both `bypass-labels` and `bypass-title-pattern` are configured, both must be satisfied to bypass the check: a bypass label alone, or a matching title alone, is not enough. Each mechanism that is left unconfigured (empty) is treated as satisfied and does not block the bypass.

When `bypass-title-pattern` is configured, include `edited` in the workflow's `types`, as shown above, so that editing the pull request title re-triggers evaluation.

Do not add a checkout step. The action reads the pull request and the trusted configuration through the `with` blocks; it must never execute code from the pull request branch.

An empty `frozen-teams` values means that no check is performed (no code freeze):

```yml
        with: 
          bypass-labels: |
            ci-remediation
          frozen-teams:
```

### Reading the frozen teams from DataDog/ci-checks

This is opt-in: nothing changes for a repository until it sets `frozen-teams-source: ci-checks`. Instead of `frozen-teams`, the action then reads the list of frozen teams of the current repository from the code freeze automation of DataDog/ci-checks: the file `frozen_teams/<github.repository, lowercased>.yml` (for example `frozen_teams/datadog/dd-trace-py.yml`) on the `code-freeze` branch of the private `DataDog/ci-checks` repository. Its location is built into the action and cannot be configured. The file is a YAML list of GitHub teams, `[]` when no team is frozen.

```yaml
        with:
          bypass-labels: |
            ci-remediation
          frozen-teams-source: ci-checks
```

`frozen-teams` must then be left out: setting both is a configuration error, and the two lists are never combined.

The action gets a short-lived token to read the file from `dd-octo-sts-action`, with the `team-freeze-guard.read-frozen-teams` trust policy of DataDog/ci-checks (`contents: read` on DataDog/ci-checks only, see [`docs/Internals/octo-sts.md`](docs/Internals/octo-sts.md)). The calling repository must be trusted by that policy. It only ever reads the file of its own repository.

**Unlike `frozen-teams`, this source fails open**: if the token exchange fails, GitHub or DataDog/ci-checks is unavailable, the file is missing (the `code-freeze` branch was deleted, or the repository belongs to no guild with code freeze enabled), or the file is not a valid YAML list of teams of the repository's organization, the check **passes**, with a warning annotation and a job summary explaining that the freeze could not be evaluated. An outage of the code freeze process must not turn into a pull request freeze for the whole organization. The token exchange step may also show its own error in that case; it does not fail the job.

### Configuration fields

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `bypass-labels` | No | None (disabled) | Newline-delimited list of labels; any one present satisfies this bypass mechanism when a participant belongs to a frozen team. Empty disables it. Matching is case-sensitive. |
| `bypass-title-pattern` | No | None (disabled) | Regular expression the pull request title must match to satisfy this bypass mechanism. Empty disables it. When combined with `bypass-labels`, both configured mechanisms must be satisfied. |
| `frozen-teams` | Yes (unless `frozen-teams-source` is `ci-checks`) | None | Newline-delimited list of frozen GitHub team slugs. An empty list disables all freezes. |
| `frozen-teams-source` | No | `input` | `input` (the `frozen-teams` input) or `ci-checks` (opt-in: read the list from DataDog/ci-checks, failing open if it cannot be read; `frozen-teams` must then be left out). See [Reading the frozen teams from DataDog/ci-checks](#reading-the-frozen-teams-from-datadogci-checks). |
| `frozen-message` | No | `Your team is frozen` | Message used as the check failure reason and summary heading when a frozen team participates. |


### Required job permissions

| Permission | Reason |
| --- | --- |
| `id-token: write` | Allows `dd-octo-sts-action` to exchange the workflow's OIDC identity for short-lived GitHub App tokens (organization members, and DataDog/ci-checks contents with `frozen-teams-source: ci-checks`). |
| `actions: write` | Allows saving the resolved team-membership cache entry for `push`, `schedule`, and `workflow_dispatch` events. |

An action cannot grant these permissions to itself; they must be declared by the calling job.


Keep `team-freeze-guard` alone in its job. `id-token: write` applies to every step in the job, so unrelated third-party actions should not share the same job.

The organization scope, Octo STS policy names, Octo STS pool, and the location of the list in DataDog/ci-checks are intentionally controlled by the action rather than exposed as repository inputs.

## Caching team membership

Resolving frozen-team membership costs one GitHub API call per configured frozen team, on every run. The action can skip that work on `pull_request_target` runs by restoring a cached result instead — but `pull_request_target` (like `pull_request`) only ever gets a **read-only** Actions cache token, so it can restore a cache entry but can never create or refresh one. 

On `push`, `schedule`, and `workflow_dispatch` events the action only resolves and caches team membership; it does not evaluate a pull request, since none of these events carry one.

The cache key is a hash of the frozen teams: of the `frozen-teams` input, or of the list read from DataDog/ci-checks with `frozen-teams-source: ci-checks` (which every run, warm-up or not, reads first). A freeze or an unfreeze in DataDog/ci-checks therefore changes the key immediately, and the next `pull_request_target` runs miss the cache and resolve membership themselves until a warm-up run caches the new list.

Pick your own `schedule` cadence. `push` on your default branch keeps the cache in step with `frozen-teams` changes; `schedule` is what keeps it in step with GitHub team-membership changes made outside this repository, so choose an interval short enough for your incident process. `workflow_dispatch` lets you force a refresh on demand.

Adding these triggers is optional. Without them, every `pull_request_target` run resolves team membership itself, as before.

The GitHub Actions cache does not let an existing entry be overwritten in place, so a `push`/`schedule`/`workflow_dispatch` run deletes the previous entry for the frozen teams' cache key (via `gh cache delete`) immediately before saving a fresh one — otherwise every warm-up run after the first would be a silent no-op and the cache would never actually reflect a GitHub team-membership change made outside this repository.

This delete-then-save sequence is not safe to run concurrently: without the `concurrency` block shown above, two overlapping warm-up runs (for example, a `schedule` run still resolving membership when a `push` run starts) can finish out of order, and whichever one finishes last wins regardless of which one actually resolved fresher data — a slower run can delete and overwrite a faster run's newer entry with its own older snapshot. The `concurrency` group above queues warm-up runs so they always execute one at a time in start order, without affecting how `pull_request_target` runs for different pull requests are scheduled.

**Enabling this cache makes the frozen teams' membership effectively public.** GitHub Actions cache restore is available to any workflow run in the repository with a cache token, even a read-only one — including a `pull_request` workflow contributed by a fork — and the cache key is derived only from the list of frozen teams, which is public in the checked-in workflow file or easy to guess. Anyone able to open a pull request against the repository can therefore add a step that restores the cache entry and reads every frozen team's full member list. Only add the `push`/`schedule`/`workflow_dispatch` triggers if that exposure is acceptable for your teams; see [`docs/limitations.md`](docs/limitations.md)'s "Cached team membership is effectively public" entry.

## Enforcing the result with a ruleset

Running the action is not sufficient by itself. Configure a GitHub repository or organization ruleset that requires the following status check on the target branch:

```text
Team freeze guard
```

Recommended rollout:

1. Add the repository configuration and workflow.
2. Run the check on representative pull requests.
3. Add the required status check to a ruleset in **Evaluate** mode.
4. Confirm that the ruleset reports the expected violations.
5. Change the ruleset to **Active**.
6. Configure the ruleset so that administrators do not silently bypass it, except for explicitly approved incident procedures.

Keep the job name stable. Changing it changes the status-check name and can leave the ruleset waiting for a check that is no longer produced.

## Expected behavior

| Situation | Result |
| --- | --- |
| No frozen teams are configured (empty `frozen-teams`, or an empty list in DataDog/ci-checks) | Pass |
| `frozen-teams-source: ci-checks` and the list cannot be read from DataDog/ci-checks (token exchange, outage, missing or invalid file) | Pass, with a warning and a job summary |
| No participant belongs to a frozen team | Pass |
| A participant belongs to a frozen team and no configured bypass mechanism is satisfied | Fail |
| A participant belongs to a frozen team and every configured bypass mechanism is satisfied | Pass |
| A participant belongs to a frozen team, both `bypass-labels` and `bypass-title-pattern` are configured, and only one of them is satisfied | Fail |
| The last remaining bypass label is removed while a participant belongs to a frozen team | Re-evaluate and fail |
| The configuration is missing or malformed | Fail |
| A configured frozen team is unknown or inaccessible | Fail |
| GitHub or Octo STS cannot be queried reliably (rate limiting, pagination, or unexpected responses) | Fail |

Example failure summary:

```text
Your team is frozen.

- @octocat belongs to frozen team @DataDog/apm-sdk.

- Bypass label: not satisfied — if your PR is meant to fix the freeze root cause, please add one of these labels: `ci-remediation`.
```

Each configured bypass mechanism gets its own line, reporting whether it is satisfied and, if not, what is required to satisfy it — for example, with both mechanisms configured and only the title pattern satisfied:

```text
Your team is frozen.

- @octocat belongs to frozen team @DataDog/apm-sdk.

- Bypass label: not satisfied — if your PR is meant to fix the freeze root cause, please add one of these labels: `ci-remediation`.
- Bypass title pattern: satisfied.
```

## Protecting the policy files

Protect this path with `CODEOWNERS` and required review from the CI-owning team:

```text
/.github/workflows/team-freeze-guard.yml
```

Otherwise, someone able to merge changes to this file could weaken or remove the enforcement policy.

See [`docs/limitations.md`](docs/limitations.md) for known operational limitations, including reconciliation after configuration or team-membership changes, label authorization, and merge queue support.
