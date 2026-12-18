// Unless explicitly stated otherwise all files in this repository are licensed
// under the Apache License Version 2.0.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2026 Datadog, Inc.

import { createHash } from 'node:crypto'
import * as core from '@actions/core'
import { getOctokit } from '@actions/github'
import { ConfigError } from './config'
import { CI_CHECKS_FULL_NAME, CI_CHECKS_REF, fetchFrozenTeams } from './github/ci-checks'
import { buildReporter, formatError, safeWriteSummary, type Reporter } from './reporting'

type Octokit = ReturnType<typeof getOctokit>

// Default value of the "frozen-teams" input in action.yml (keep both in sync).
// It tells "not set" apart from an explicitly empty value (freeze disabled).
export const FROZEN_TEAMS_NOT_SET = '__frozen-teams-not-set__'

const CACHE_KEY_PREFIX = 'team-freeze-guard-membership-'

export type FrozenTeamsSource = 'input' | 'ci-checks'

export interface PrepareFrozenTeamsInput {
  frozenTeamsInput: string
  // The raw (untrimmed) "frozen-teams-source" input: "input" (default, also
  // when empty) or "ci-checks" (opt-in).
  frozenTeamsSource: string
  // github.repository ("owner/repo").
  repository: string
  // Output of the dd-octo-sts step for DataDog/ci-checks; empty when the step
  // was skipped or the exchange failed.
  ciChecksToken: string | undefined
  createOctokit: (token: string) => Octokit
  reporter: Reporter
}

export interface PreparedFrozenTeams {
  source: FrozenTeamsSource
  // Whether every following step can be skipped: no frozen team, or the list
  // could not be fetched (fail open).
  skip: boolean
  // Newline-delimited frozen teams, passed to the "Resolve frozen team
  // membership" step as its "frozen-teams" input.
  frozenTeams: string
  // Key of the team-membership cache entry; empty when skip is true.
  cacheKey: string
}

export async function prepareFrozenTeams(input: PrepareFrozenTeamsInput): Promise<PreparedFrozenTeams | ConfigError> {
  // Exact, case-sensitive match, no trimming: any other spelling of "ci-checks"
  // is a configuration error rather than a silent fail open. action.yml's token
  // step condition (inputs.frozen-teams-source == 'ci-checks') is a
  // case-insensitive, untrimmed comparison, so it runs for every value accepted
  // here as "ci-checks"; the values it also runs for ("CI-Checks") fail here.
  const source = input.frozenTeamsSource === '' ? 'input' : input.frozenTeamsSource
  if (source === 'input') {
    return prepareFromInput(input.frozenTeamsInput, input.reporter)
  }
  if (source !== 'ci-checks') {
    return new ConfigError(`frozen-teams-source ${JSON.stringify(source)} is invalid. Use exactly "input" (the default) or "ci-checks".`)
  }
  if (input.frozenTeamsInput !== FROZEN_TEAMS_NOT_SET) {
    return new ConfigError(
      'frozen-teams must not be set when frozen-teams-source is "ci-checks": the frozen teams are then read from DataDog/ci-checks.',
    )
  }
  return prepareFromCiChecks(input)
}

// Unchanged behaviour of the "frozen-teams" input: the raw value is passed
// through as is, the "not set" sentinel included (and validated later, failing
// closed, by the resolve step), and
// the cache key is a hash of the raw value.
function prepareFromInput(frozenTeamsInput: string, reporter: Reporter): PreparedFrozenTeams {
  const empty = !frozenTeamsInput.split(/\r\n|\r|\n/).some((line) => line.trim().length > 0)
  if (empty) {
    reporter.info('No frozen teams configured; passing without evaluating participants.')
  }
  return {
    source: 'input',
    skip: empty,
    frozenTeams: frozenTeamsInput,
    // Changes immediately on a frozen-teams config change; how often the cached
    // membership itself refreshes is up to the calling repository's push/schedule/
    // workflow_dispatch cadence.
    cacheKey: buildCacheKey(frozenTeamsInput),
  }
}

async function prepareFromCiChecks(input: PrepareFrozenTeamsInput): Promise<PreparedFrozenTeams> {
  let path: string
  let frozenTeams: string[]
  try {
    if (!input.ciChecksToken) {
      throw new Error(
        `Could not get a dd-octo-sts token to read ${CI_CHECKS_FULL_NAME} (see the "Exchange OIDC identity for a ${CI_CHECKS_FULL_NAME} read token" step).`,
      )
    }
    ;({ path, frozenTeams } = await fetchFrozenTeams({
      octokit: input.createOctokit(input.ciChecksToken),
      repository: input.repository,
      repoOwner: input.repository.split('/')[0],
    }))
  } catch (error) {
    await reportFailOpen(input.reporter, input.repository, error)
    return { source: 'ci-checks', skip: true, frozenTeams: '', cacheKey: '' }
  }

  // Sorted so that the cache key only depends on the set of frozen teams.
  const normalized = [...frozenTeams].sort().join('\n')

  if (frozenTeams.length === 0) {
    input.reporter.info(
      `No frozen teams in ${path} on the ${CI_CHECKS_REF} branch of ${CI_CHECKS_FULL_NAME}; passing without evaluating participants.`,
    )
  } else {
    input.reporter.info(
      `Frozen teams read from ${path} on the ${CI_CHECKS_REF} branch of ${CI_CHECKS_FULL_NAME}: ${frozenTeams.join(', ')}.`,
    )
  }

  return {
    source: 'ci-checks',
    skip: frozenTeams.length === 0,
    frozenTeams: normalized,
    // Changes as soon as ci-checks freezes or unfreezes a team.
    cacheKey: buildCacheKey(normalized),
  }
}

export function buildCacheKey(frozenTeams: string): string {
  return `${CACHE_KEY_PREFIX}${createHash('sha256').update(frozenTeams, 'utf8').digest('hex').slice(0, 16)}`
}

export const FAIL_OPEN_WARNING_PREFIX = 'The team freeze could not be evaluated, so this check passes'

// An outage of the code freeze process (dd-octo-sts, GitHub, ci-checks, a
// deleted branch or a broken file) must not block every pull request, so this
// passes with a visible warning instead of failing; see "Consumption by
// repositories" in DataDog/ci-checks' docs/code-freeze.md.
async function reportFailOpen(reporter: Reporter, repository: string, error: unknown): Promise<void> {
  const reason = formatError(error)
  reporter.warning(`${FAIL_OPEN_WARNING_PREFIX}: ${reason}`)
  await safeWriteSummary(
    reporter,
    [
      '## Team freeze could not be evaluated',
      '',
      `The frozen teams of \`${repository}\` could not be read from the \`${CI_CHECKS_REF}\` branch of \`${CI_CHECKS_FULL_NAME}\`:`,
      '',
      `> ${reason.replace(/\r?\n/g, ' ')}`,
      '',
      'This check passes (fails open) so that an outage of the code freeze process does not block every pull request: ' +
        'teams frozen in ci-checks are **not** enforced on this run.',
    ].join('\n'),
  )
}

export function run(): void {
  const reporter = buildReporter()
  runWithReporter(reporter).catch((error: unknown) => {
    core.setFailed(`Failed to prepare the frozen teams: ${formatError(error)}`)
  })
}

async function runWithReporter(reporter: Reporter): Promise<void> {
  const prepared = await prepareFrozenTeams({
    // Not trimmed: the cache key is a hash of the raw value, as it always was.
    frozenTeamsInput: core.getInput('frozen-teams', { trimWhitespace: false }),
    frozenTeamsSource: core.getInput('frozen-teams-source', { trimWhitespace: false }),
    // Validated when building the path of the file to fetch.
    repository: process.env.GITHUB_REPOSITORY ?? '',
    ciChecksToken: process.env.CI_CHECKS_TOKEN,
    createOctokit: (token) => getOctokit(token),
    reporter,
  })
  if (prepared instanceof ConfigError) {
    core.setFailed(prepared.message)
    return
  }
  core.setOutput('source', prepared.source)
  core.setOutput('skip', prepared.skip ? 'true' : 'false')
  core.setOutput('frozen-teams', prepared.frozenTeams)
  core.setOutput('cache-key', prepared.cacheKey)
}

if (require.main === module) {
  run()
}
