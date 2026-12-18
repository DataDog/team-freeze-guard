// Unless explicitly stated otherwise all files in this repository are licensed
// under the Apache License Version 2.0.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2026 Datadog, Inc.

export interface Config {
  bypassLabels: string[]
  bypassTitlePattern: string
  frozenMessage: string
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export interface ParseConfigInput {
  bypassLabels: string | undefined
  bypassTitlePattern: string | undefined
  frozenMessage: string | undefined
}

const TEAM_ENTRY_PATTERN = /^@([^/]+)\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/

export function parseConfig(input: ParseConfigInput): Config | ConfigError {
  if (input.bypassLabels === undefined || input.bypassTitlePattern === undefined || input.frozenMessage === undefined) {
    return new ConfigError(
      'The "bypass-labels", "bypass-title-pattern" and "frozen-message" inputs are required and must be provided by the calling workflow.',
    )
  }

  const bypassLabels = parseBypassLabels(input.bypassLabels)
  const bypassTitlePattern = parseBypassTitlePattern(input.bypassTitlePattern)
  if (bypassTitlePattern instanceof ConfigError) {
    return bypassTitlePattern
  }

  return { bypassLabels, bypassTitlePattern, frozenMessage: input.frozenMessage }
}

function splitLines(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function parseBypassTitlePattern(raw: string): string | ConfigError {
  const pattern = raw.trim()
  if (pattern.length === 0) {
    return ''
  }

  try {
    new RegExp(pattern)
  } catch {
    return new ConfigError(`bypass-title-pattern "${pattern}" is not a valid regular expression.`)
  }

  return pattern
}

function parseBypassLabels(raw: string): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of splitLines(raw)) {
    if (!seen.has(entry)) {
      seen.add(entry)
      result.push(entry)
    }
  }
  return result
}

export function parseFrozenTeamsInput(raw: string | undefined, repoOwner: string): string[] | ConfigError {
  if (raw === undefined) {
    return new ConfigError('The "frozen-teams" input is required and must be provided by the calling workflow.')
  }
  return parseFrozenTeams(raw, repoOwner)
}

function parseFrozenTeams(raw: string, repoOwner: string): string[] | ConfigError {
  return parseFrozenTeamEntries(splitLines(raw), repoOwner)
}

// Validates and deduplicates already-split frozen team entries, whatever their
// source (the "frozen-teams" input, or the list fetched from DataDog/ci-checks).
export function parseFrozenTeamEntries(entries: string[], repoOwner: string): string[] | ConfigError {
  const seen = new Set<string>()
  const result: string[] = []
  for (const entry of entries) {
    const match = TEAM_ENTRY_PATTERN.exec(entry)
    if (!match) {
      return new ConfigError(
        `frozen-teams entry "${entry}" is not a valid GitHub team slug. Use the "@org/team-slug" format, e.g. "@my-org/my-team".`,
      )
    }

    const [, org, slug] = match
    if (org !== repoOwner) {
      return new ConfigError(
        `frozen-teams entry "${entry}" belongs to organization "${org}", but this repository belongs to organization "${repoOwner}". Frozen teams must belong to the repository's own organization.`,
      )
    }

    const normalized = `@${org}/${slug}`
    if (!seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}
