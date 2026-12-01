/**
 * Durable state for OpenEvolve runs.
 *
 * Every run lives in `<workspace>/evolution/runs/<runId>/` and owns its own
 * files; the profile keeps only an index of where those directories are, so the
 * sidebars can list runs across workspaces without knowing which session is
 * open. Session logs stay untouched: this module is the single writer of every
 * file under a run directory (the sidecar writes only `.dsh/`).
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const FILE_NAMES = {
  initial: 'initial_program.py',
  evaluator: 'evaluator.py',
  config: 'config.yaml',
  plan: 'plan.md',
}

export const RUN_SCHEMA_VERSION = 1

/**
 * Directory holding every known run, outside any workspace.
 *
 * DSH only injects DSH_PROFILE_DIR into child processes, and the host process sometimes
 * lacks it; two sides computing their own paths would desync UI and CLI, so an existing index.json wins.
 */
export function indexDirectory() {
  // Explicit override for tests and multi-instance debugging; outranks every inference below.
  const override = process.env.DSH_OPENEVOLVE_INDEX_DIR
  if (override) return override
  const home = process.env.HOME || '.'
  const candidates = [
    process.env.DSH_PROFILE_DIR ? path.join(process.env.DSH_PROFILE_DIR, 'openevolve') : null,
    path.join(home, '.dsh', 'openevolve'),
  ].filter(Boolean)
  const existing = candidates.find(directory => fs.existsSync(path.join(directory, 'index.json')))
  if (existing) return existing
  return candidates[0] || path.join(home, '.dsh', 'openevolve')
}

export function indexPath() {
  return path.join(indexDirectory(), 'index.json')
}

/** Absolute `<workspace>/evolution/runs`. */
export function runsRoot(workspace) {
  return path.join(workspace, 'evolution', 'runs')
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(temporary, file)
}

export function readIndex() {
  const index = readJson(indexPath(), null)
  return Array.isArray(index?.runs) ? index.runs : []
}

function writeIndex(runs) {
  writeJsonAtomic(indexPath(), { schemaVersion: RUN_SCHEMA_VERSION, updatedAt: new Date().toISOString(), runs })
}

/** Replace (or append) one index entry keyed by runId. */
export function upsertIndex(entry) {
  const runs = readIndex().filter(item => item.runId !== entry.runId)
  runs.push(entry)
  runs.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
  writeIndex(runs.slice(0, 200))
}

export function removeIndex(runId) {
  writeIndex(readIndex().filter(item => item.runId !== runId))
}

export function indexEntry(run) {
  return {
    runId: run.runId,
    title: run.title,
    workspace: run.workspace,
    runDir: run.runDir,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    bestScore: run.lastBestScore ?? null,
    bestError: run.lastBestError ?? '',
    bestUsable: run.lastBestFeasible !== false && !(run.lastBestError),
  }
}

function slugOf(title) {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return slug || 'run'
}

export function newRunId(title) {
  const now = new Date()
  const pad = value => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${stamp}-${slugOf(title)}`
}

/** The four files whose contents an approval binds to. */
export function boundFiles(runDir) {
  return [FILE_NAMES.initial, FILE_NAMES.evaluator, FILE_NAMES.config]
}

/** Dependency file list (relative to the run directory): modules copied in from the workspace by prepare that evolution does not mutate. */
function dependencyFiles(runDir) {
  const run = readJson(path.join(runDir, 'run.json'), null)
  if (!run || !Array.isArray(run.dependencies)) return []
  return run.dependencies
    .map(item => (item && typeof item.path === 'string' ? item.path : ''))
    .filter(item => item && !item.startsWith('..') && !path.isAbsolute(item))
}

/**
 * sha256 over just the two files a user actually reviews: the initial program and
 * the evaluator. Approval uses it to decide whether a numeric retune (iterations /
 * checkpoint interval) may rebind the existing approval: as long as the code the
 * user approved is byte-identical, changing the budget is not a new approval.
 * Imported modules copied at prepare are part of the approved code too: editing one
 * changes the program's behavior, so it belongs in both hashes.
 */
export function codeHash(runDir, pythonPath) {
  const hash = crypto.createHash('sha256')
  hash.update(`python:${pythonPath || ''}\n`)
  const names = [FILE_NAMES.initial, FILE_NAMES.evaluator, ...dependencyFiles(runDir)]
  for (const name of names) {
    const file = path.join(runDir, name)
    if (!fs.existsSync(file)) return null
    hash.update(`${name}\n`)
    hash.update(fs.readFileSync(file))
    hash.update('\n')
  }
  return hash.digest('hex')
}

/** sha256 over the bound files plus the interpreter, or null when incomplete. */
export function filesHash(runDir, pythonPath) {
  const hash = crypto.createHash('sha256')
  hash.update(`python:${pythonPath || ''}\n`)
  for (const name of [...boundFiles(runDir), ...dependencyFiles(runDir)]) {
    const file = path.join(runDir, name)
    if (!fs.existsSync(file)) return null
    hash.update(`${name}\n`)
    hash.update(fs.readFileSync(file))
    hash.update('\n')
  }
  return hash.digest('hex')
}

export function createRun({ workspace, title, goal, initialCode, evaluatorCode, sources, configText, planText, budget, environment }) {
  const runId = newRunId(title)
  const runDir = path.join(runsRoot(workspace), runId)
  fs.mkdirSync(path.join(runDir, '.dsh'), { recursive: true })
  fs.writeFileSync(path.join(runDir, FILE_NAMES.initial), initialCode, 'utf8')
  fs.writeFileSync(path.join(runDir, FILE_NAMES.evaluator), evaluatorCode, 'utf8')
  fs.writeFileSync(path.join(runDir, FILE_NAMES.config), configText, 'utf8')
  if (planText) fs.writeFileSync(path.join(runDir, FILE_NAMES.plan), planText, 'utf8')
  const now = new Date().toISOString()
  const run = {
    schemaVersion: RUN_SCHEMA_VERSION,
    runId,
    title,
    workspace,
    runDir,
    createdAt: now,
    updatedAt: now,
    status: 'draft',
    goal: {
      statement: goal.statement,
      metricLabel: goal.metricLabel || 'combined_score',
      targetScore: typeof goal.targetScore === 'number' ? goal.targetScore : null,
    },
    budget: { maxIterations: budget.maxIterations },
    environment,
    files: FILE_NAMES,
    sources: sources && (sources.initial || sources.evaluator) ? sources : null,
    dependencies: null,
    filesHash: filesHash(runDir, environment.pythonPath),
    validation: null,
    approval: null,
    lastRun: null,
    lastBestScore: null,
    lastBestError: '',
  }
  saveRun(runDir, run)
  upsertIndex(indexEntry(run))
  return run
}

export function runDirOf(runId) {
  const entry = readIndex().find(item => item.runId === runId)
  if (!entry) return null
  return entry.runDir
}

export function readRun(runDir) {
  const run = readJson(path.join(runDir, 'run.json'), null)
  if (!run) throw new Error(`run.json does not exist: ${runDir}`)
  return run
}

export function saveRun(runDir, run) {
  run.updatedAt = new Date().toISOString()
  writeJsonAtomic(path.join(runDir, 'run.json'), run)
  return run
}

/** run.json + the sidecar's live status snapshot, for one run. */
export function readRunState(runDir) {
  const run = readRun(runDir)
  const status = readJson(path.join(runDir, '.dsh', 'status.json'), null)
  return { run, status }
}

/** The newest `limit` events with seq > afterSeq (oldest first). */
export function readEvents(runDir, afterSeq = 0, limit = 400) {
  const file = path.join(runDir, '.dsh', 'events.jsonl')
  const events = []
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { events, lastSeq: 0 }
  }
  let lastSeq = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      continue
    }
    lastSeq = Math.max(lastSeq, Number(event.seq) || 0)
    if (Number(event.seq) > afterSeq) events.push(event)
  }
  return { events: events.slice(-limit), lastSeq }
}

/** Every program the sidecar recorded, code stripped (list view). */
export function readPrograms(runDir) {
  const file = path.join(runDir, '.dsh', 'programs.jsonl')
  const programs = []
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { programs, hasRecords: false }
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      continue
    }
    const { code, ...rest } = record
    programs.push({ ...rest, codeBytes: typeof code === 'string' ? code.length : 0 })
  }
  programs.sort((a, b) => (Number(a.iteration) - Number(b.iteration)) || (Number(a.generation) - Number(b.generation)))
  return { programs, hasRecords: true }
}

/** One recorded program including its source. */
export function readProgram(runDir, programId) {
  const file = path.join(runDir, '.dsh', 'programs.jsonl')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes(programId)) continue
    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (record.id === programId) return record
  }
  return null
}

/** Best program as the run currently knows it, with its source when available. */
export function readBest(runDir) {
  const output = path.join(runDir, 'openevolve_output')
  const info = readJson(path.join(output, 'best', 'best_program_info.json'), null)
  let code = null
  try {
    code = fs.readFileSync(path.join(output, 'best', 'best_program.py'), 'utf8')
  } catch {
    code = null
  }
  const status = readJson(path.join(runDir, '.dsh', 'status.json'), null)
  return { info, code, best: status?.best ?? null }
}

/** One of the run's own files, refusing anything outside the allowlist. */
export function readRunFile(runDir, name) {
  const allowed = new Set([...boundFiles(runDir), FILE_NAMES.plan])
  if (!allowed.has(name)) throw new Error(`Reading ${name} is not allowed`)
  return fs.readFileSync(path.join(runDir, name), 'utf8')
}
