
## Octo STS trust policy

The action internally requests an organization-scoped token from `dd-octo-sts-action`, which is internal to DataDog. As a direct consequence, this GitHub Action won't work on any repository other than DataDog's.

The corresponding trust policy must:

- Trust the calling repository and its protected workflow context.
- Grant only the GitHub organization `Members: read` permission.
- Be stored in the canonical organization trust-policy location.

The real policy is published org-wide in `DataDog/.github` at `.github/chainguard/team-freeze-guard.read-org-members.sts.yaml` (added in [DataDog/.github#457](https://github.com/DataDog/.github/pull/457)), referenced from `action.yml` as `scope: DataDog`, `policy: team-freeze-guard.read-org-members`:

```yaml
issuer: https://token.actions.githubusercontent.com

subject_pattern: repo:DataDog/(dd-trace-js:ref:refs/heads/master|system-tests:ref:refs/heads/main|team-freeze-guard:ref:refs/heads/main)

claim_pattern:
  event_name: pull_request_target|push|schedule|workflow_dispatch
  ref: refs/heads/(main|master)
  repository: DataDog/(dd-trace-js|system-tests|team-freeze-guard)

permissions:
  members: read
```

`team-freeze-guard` is a reusable composite action meant to be adopted by many repos, but this policy only authorizes the specific repos it lists, added as they onboard — the OIDC identity for a caller invoking this action reflects the *caller's* repo, not `team-freeze-guard`'s, so broadening this to match any DataDog repo is a deliberate decision to avoid (requiring explicit confirmation per the dd-octo-sts guide's guardrails on broad patterns), not something to guess at preemptively. `subject_pattern` pairs each onboarded repo with its own default branch explicitly (`main` vs. `master`) rather than a flat cross product of repos and branches, which would otherwise also wrongly accept, e.g., `system-tests` on `master`. Add further repos (and their branch) to `subject_pattern` and `claim_pattern.repository` as they onboard.

`claim_pattern.event_name` accepts `push`, `schedule`, and `workflow_dispatch` in addition to `pull_request_target`, so that the team-membership cache warm-up runs described in the README's "Caching team membership" section (and `action.yml`'s "Exchange OIDC identity for an org-scoped GitHub token" step) can obtain a token too. This does not broaden which repos or branches are trusted — `subject_pattern` and `claim_pattern.ref`/`repository` still restrict the token to each onboarded repo's own default branch — it only adds the additional trigger events those same trusted workflows use to keep the cache warm.

This file documents the policy; it is not the policy itself. The change above must also be made to `.github/chainguard/team-freeze-guard.read-org-members.sts.yaml` in `DataDog/.github` via its own reviewed pull request (following the precedent of [DataDog/.github#457](https://github.com/DataDog/.github/pull/457)) before any repo's `push`/`schedule`/`workflow_dispatch` warm-up run can successfully exchange its OIDC identity — until that lands, those runs will keep failing the Octo STS exchange with an event-claim mismatch.

The underlying Octo STS GitHub App installation must itself have `Members: read`; a trust policy cannot grant permissions that the App does not possess.

## DataDog/ci-checks read policy

With the opt-in `frozen-teams-source: ci-checks` input, the action reads the list of frozen teams of the current repository from `frozen_teams/<github.repository, lowercased>.yml` on the `code-freeze` branch of the private `DataDog/ci-checks` repository (see the "Consumption by repositories" and "Security considerations" sections of [DataDog/ci-checks' `docs/code-freeze.md`](https://github.com/DataDog/ci-checks/blob/main/docs/code-freeze.md)). It gets a token for that from a second, repository-scoped, trust policy, referenced from `action.yml`'s "Exchange OIDC identity for a DataDog/ci-checks read token" step as `scope: DataDog/ci-checks`, `policy: team-freeze-guard.read-frozen-teams`. That step is the only place where the policy name is set.

The policy lives in DataDog/ci-checks, at `.github/chainguard/team-freeze-guard.read-frozen-teams.sts.yaml`, and is added there by its own reviewed pull request:

```yaml
# dd-octo-sts trust policy: lets DataDog/team-freeze-guard read the frozen teams of the repository it runs in,
# see docs/code-freeze.md#consumption-by-repositories
issuer: https://token.actions.githubusercontent.com

subject_pattern: repo:DataDog/(dd-trace-js:ref:refs/heads/master|system-tests:ref:refs/heads/main|team-freeze-guard:ref:refs/heads/main)

claim_pattern:
  event_name: pull_request_target|push|schedule|workflow_dispatch
  ref: refs/heads/(main|master)
  repository: DataDog/(dd-trace-js|system-tests|team-freeze-guard)

permissions:
  contents: read
```

- **Permissions**: `contents: read` only, and the policy being repository-scoped, on DataDog/ci-checks only, as required by the "Security considerations" of `docs/code-freeze.md`. The token cannot be narrowed to the `code-freeze` branch or to `frozen_teams/`; the action only requests the file of its own repository, but any step of the calling job could use the token to read the rest of DataDog/ci-checks. This is one more reason to keep `team-freeze-guard` alone in its job.
- **Identity**: the OIDC identity is the *calling* repository's, on its default branch, exactly like the `team-freeze-guard.read-org-members` policy above: the two policies must trust the same repositories, and a repository that opts in with `frozen-teams-source: ci-checks` must be added to both. Repositories that keep the default `input` source never request this token.
- **Events**: `push`, `schedule` and `workflow_dispatch` are needed besides `pull_request_target`, because cache warm-up runs read the list too: the membership cache key is a hash of it.

Until this policy is merged in DataDog/ci-checks, or for a repository it does not trust, the token exchange fails and the action fails open: the check passes with a warning and a job summary. The exchange step is `continue-on-error`, so it can show an error without failing the job.

The dd-octo-sts GitHub App installation on DataDog/ci-checks must itself have `Contents: read`, which it already has for the `code-freeze-write` policy (`contents: write`).
