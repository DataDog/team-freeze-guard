// Unless explicitly stated otherwise all files in this repository are licensed
// under the Apache License Version 2.0.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2026 Datadog, Inc.

import type { getOctokit } from '@actions/github'
import { parse as parseYaml } from 'yaml'
import { ConfigError, parseFrozenTeamEntries } from '../config'

type Octokit = ReturnType<typeof getOctokit>

// Location of the generated lists, see "Consumption by repositories" in
// DataDog/ci-checks' docs/code-freeze.md. Built into the action on purpose:
// consuming repositories cannot point it anywhere else.
export const CI_CHECKS_OWNER = 'DataDog'
export const CI_CHECKS_REPO = 'ci-checks'
export const CI_CHECKS_REF = 'code-freeze'
export const CI_CHECKS_FULL_NAME = `${CI_CHECKS_OWNER}/${CI_CHECKS_REPO}`

const FETCH_TIMEOUT_MS = 30_000

// GitHub owner and repository names only use these characters. Checked before
// building the path so that the action can only ever read the file of a
// well-formed "owner/repo" (no "..", no extra "/").
const REPOSITORY_PATTERN = /^[a-z0-9-]+\/[a-z0-9._-]+$/

export class FrozenTeamsFetchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'FrozenTeamsFetchError'
  }
}

// `frozen_teams/<github.repository, lowercased>.yml`: GitHub names are
// case-insensitive, and ci-checks writes the lowercased full name.
export function frozenTeamsPath(repository: string): string {
  const lowercased = repository.toLowerCase()
  const repoName = lowercased.split('/')[1] ?? ''
  if (!REPOSITORY_PATTERN.test(lowercased) || repoName === '.' || repoName === '..') {
    throw new FrozenTeamsFetchError(`"${repository}" is not a valid "owner/repo" repository name.`)
  }
  return `frozen_teams/${lowercased}.yml`
}

export interface FetchFrozenTeamsInput {
  // Read-only token on DataDog/ci-checks, issued by dd-octo-sts.
  octokit: Octokit
  // The current repository ("owner/repo", as in github.repository). Only its
  // own file is ever fetched.
  repository: string
  repoOwner: string
}

export interface FetchedFrozenTeams {
  path: string
  frozenTeams: string[]
}

export async function fetchFrozenTeams(input: FetchFrozenTeamsInput): Promise<FetchedFrozenTeams> {
  const path = frozenTeamsPath(input.repository)
  const content = await fetchFile(input.octokit, path)
  return { path, frozenTeams: parseFrozenTeamsFile(content, path, input.repoOwner) }
}

async function fetchFile(octokit: Octokit, path: string): Promise<string> {
  const location = `${path} on the ${CI_CHECKS_REF} branch of ${CI_CHECKS_FULL_NAME}`
  let data: unknown
  try {
    const response = await octokit.rest.repos.getContent({
      owner: CI_CHECKS_OWNER,
      repo: CI_CHECKS_REPO,
      path,
      ref: CI_CHECKS_REF,
      mediaType: { format: 'raw' },
      request: { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    })
    data = response.data
  } catch (error) {
    const status = getHttpStatus(error)
    if (status === 404) {
      throw new FrozenTeamsFetchError(
        `${location} was not found. Either the ${CI_CHECKS_REF} branch was deleted, or this repository does not belong to any guild with code freeze enabled.`,
        { cause: error },
      )
    }
    if (status === 401 || status === 403) {
      throw new FrozenTeamsFetchError(`Access to ${location} was denied (HTTP ${status}).`, { cause: error })
    }
    const detail = error instanceof Error ? `: ${error.message}` : ''
    throw new FrozenTeamsFetchError(`Failed to fetch ${location}${detail}`, { cause: error })
  }

  if (typeof data !== 'string') {
    throw new FrozenTeamsFetchError(`Unexpected response when fetching ${location}: expected the raw file content.`)
  }
  return data
}

// The file is a YAML list of "@org/team-slug" handles, `[]` when nothing is
// frozen. Anything else is rejected rather than guessed at.
export function parseFrozenTeamsFile(content: string, path: string, repoOwner: string): string[] {
  let parsed: unknown
  try {
    parsed = parseYaml(content)
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : ''
    throw new FrozenTeamsFetchError(`${path} is not valid YAML${detail}`, { cause: error })
  }

  if (!Array.isArray(parsed)) {
    throw new FrozenTeamsFetchError(`${path} must contain a YAML list of GitHub teams ("[]" when no team is frozen).`)
  }

  const entries: string[] = []
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== 'string') {
      throw new FrozenTeamsFetchError(`${path} must only contain strings, found ${JSON.stringify(entry)}.`)
    }
    entries.push(entry.trim())
  }

  const frozenTeams = parseFrozenTeamEntries(entries, repoOwner)
  if (frozenTeams instanceof ConfigError) {
    throw new FrozenTeamsFetchError(`${path} is invalid: ${frozenTeams.message}`)
  }
  return frozenTeams
}

function getHttpStatus(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const { status } = error as { status: unknown }
    return typeof status === 'number' ? status : null
  }
  return null
}
