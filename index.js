/**
 * Host half of the OpenEvolve plugin.
 *
 * Owns the run directories (`<workspace>/evolution/runs/<id>/`), talks to the
 * interpreter the user chose, launches the sidecar that drives OpenEvolve, and
 * serves the two sidebars over one cookie-gated JSON route. The agent reaches
 * the same operations through the `openevolve` tool; approval is deliberately
 * absent from that tool because only the user may grant it.
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

import {
  FILE_NAMES,
  createRun,
  codeHash,
  filesHash,
  indexEntry,
  readBest,
  readEvents,
  readProgram,
  readPrograms,
  readIndex,
  readRun,
  readRunFile,
  readRunState,
  runDirOf,
  removeIndex,
  saveRun,
  upsertIndex,
} from './lib/store.js'
import {
  SIDECAR_SCRIPT,
  candidateInterpreters,
  buildConfig,
  detectEnvironment,
  probeEnvironment,
  rememberedEnvironment,
  runProcess,
  selfcheck,
} from './lib/py.js'
import { llmEnv, publicSettings, readSettings, saveSettings, settingsPath } from './lib/settings.js'

export const name = 'openevolve'

/** The route carrier, the trust fence in front of it, and the tool registry. */
export const inject = ['webServer', 'connection', 'tools']

const ROUTE_PREFIX = '/evolve'
const MAX_BODY_BYTES = 256 * 1024

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function pidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function nowIso() {
  return new Date().toISOString()
}

export function apply(ctx) {
  const connection = () => Reflect.get(ctx, 'connection')
  /** Child processes this plugin started, keyed by runId, for exit bookkeeping. */
  const children = new Map()
  // Self-checks re-run automatically after a settings/code save. One run costs four or
  // five evaluations plus an LLM probe; on a slow evaluator that is tens of seconds, so it
  // never blocks the save request and the UI polls overview's `validating` for progress.
  const validating = new Map()
  const recheckPending = new Set()

  /* ---------------------------------------------------------------- helpers */

  function requireDir(runId) {
    const dir = runDirOf(runId)
    if (!dir || !fs.existsSync(dir)) throw new Error(`Run ${runId} not found`)
    return dir
  }

  function runningPid(run, status) {
    const pid = status?.pid || run.lastRun?.pid
    if (run.status !== 'running' && status?.status !== 'running') return null
    return pidAlive(pid) ? pid : null
  }

  function overview(runDir, afterSeq) {
    const { run, status } = readRunState(runDir)
    const { events, lastSeq } = readEvents(runDir, Number(afterSeq) || 0)
    return {
      run,
      status,
      events,
      lastSeq,
      best: status?.best ?? readBest(runDir).best,
      pid: runningPid(run, status),
      checkpoint: latestCheckpoint(runDir),
      attempts: attemptCount(runDir),
      filesHash: filesHash(runDir, run.environment?.pythonPath),
      validating: validating.has(run.runId),
    }
  }

  /** Counts directories only, for the "previous attempts N" heading in the right sidebar/record area; reads no JSON. */
  function attemptCount(dir) {
    try {
      return fs.readdirSync(path.join(dir, '.dsh', 'attempts'), { withFileTypes: true })
        .filter(entry => entry.isDirectory()).length
    } catch (error) {
      return 0
    }
  }

  /**
   * Previous attempts: every "run again" moves the whole previous site into .dsh/attempts/<stamp>/.
   * This reads summaries only, for the collapsible block under "evolution record" in the left sidebar.
   */
  function readAttempts(dir) {
    const root = path.join(dir, '.dsh', 'attempts')
    let stamps = []
    try {
      stamps = fs.readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
    } catch (error) {
      return []
    }
    const countLines = (target, name) => {
      try {
        return fs.readFileSync(path.join(target, name), 'utf8').split('\n').filter(Boolean).length
      } catch (error) {
        return 0
      }
    }
    const countCheckpoints = target => {
      try {
        return fs.readdirSync(path.join(target, 'openevolve_output', 'checkpoints'))
          .filter(name => name.startsWith('checkpoint_')).length
      } catch (error) {
        return 0
      }
    }
    return stamps.sort().reverse().map(stamp => {
      const target = path.join(root, stamp)
      let info = null
      try {
        info = JSON.parse(fs.readFileSync(path.join(target, 'attempt.json'), 'utf8'))
      } catch (error) {
        info = null
      }
      return {
        stamp,
        path: path.relative(dir, target),
        archivedAt: info?.archivedAt ?? null,
        kind: info?.kind ?? null,
        reason: info?.reason ?? null,
        checkpoint: info?.checkpoint ?? null,
        run: info?.run ?? null,
        events: countLines(target, 'events.jsonl'),
        programs: countLines(target, 'programs.jsonl'),
        checkpoints: countCheckpoints(target),
      }
    })
  }

  function listRuns() {
    const entries = readIndex()
    return entries.map(entry => {
      const dir = entry.runDir
      if (!fs.existsSync(dir)) return { ...entry, missing: true }
      try {
        const run = readRun(dir)
        return { ...indexEntry(run), missing: false }
      } catch {
        return { ...entry, missing: true }
      }
    })
  }

  /* --------------------------------------------------------------- commands */

  /** Per-source-file limit: a larger seed program or evaluator should not be copied straight into a run directory. */
  const MAX_SOURCE_BYTES = 1024 * 1024

  /**
   * Resolve a path passed to prepare to a file inside the workspace and read it as text.
   * Only plain text files inside the workspace are accepted: escaping paths, directories, binary content and anything over 1 MB all raise an error.
   */
  function readSourceFile(workspace, value, label) {
    const raw = String(value || '').trim()
    if (!raw) return null
    let real
    try {
      real = fs.realpathSync(path.resolve(workspace, raw))
    } catch {
      throw new Error(`${label} points at a file that does not exist: ${raw}`)
    }
    const root = fs.realpathSync(workspace)
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error(`${label} must live inside the workspace: ${raw}`)
    }
    const stat = fs.statSync(real)
    if (!stat.isFile()) throw new Error(`${label} is not a file: ${raw}`)
    if (stat.size > MAX_SOURCE_BYTES) throw new Error(`${label} exceeds 1 MB: ${raw}`)
    const text = fs.readFileSync(real, 'utf8')
    if (text.includes('\u0000')) throw new Error(`${label} is not a text file: ${raw}`)
    return {
      path: path.relative(root, real),
      absPath: real,
      text,
      sha256: crypto.createHash('sha256').update(text).digest('hex'),
    }
  }

  /** Script that scans imports; prepare uses it to find dependencies and validate uses the same implementation to judge them. */
  const DEPENDENCY_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'python', 'deps.py')
  /** Dependency copy limit: any more stops looking like "a few modules next to the seed program" and starts looking like a whole repository moved in. */
  const MAX_DEPENDENCY_FILES = 400
  const MAX_DEPENDENCY_BYTES = 8 * 1024 * 1024

  /** Copy one module recursively (single file or package directory); once the budget runs out the rest is skipped and the caller reports it. */
  function copyDependencyTree(source, target, relative, budget, copied) {
    if (budget.files >= MAX_DEPENDENCY_FILES) {
      budget.skipped = true
      return
    }
    const stat = fs.statSync(source)
    if (stat.isFile()) {
      if (budget.bytes + stat.size > MAX_DEPENDENCY_BYTES) {
        budget.skipped = true
        return
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(source, target)
      budget.files += 1
      budget.bytes += stat.size
      copied.push({
        path: relative,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'),
      })
      return
    }
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue
      copyDependencyTree(
        path.join(source, entry.name),
        path.join(target, entry.name),
        path.posix.join(relative, entry.name),
        budget,
        copied,
      )
    }
  }

  /**
   * Copy the workspace modules imported by the seed program and the evaluator into the run directory.
   *
   * The run directory is also the working directory and sys.path[0] during evolution, so files land at their
   * path under a resolution root: `import helper` yields helper.py, `import pkg` yields the whole pkg/ directory.
   * Resolution roots are, in order, the source file's directory and the workspace root; for a module name
   * found twice, the first resolution wins. Returns the copied files (relative path + sha256) for run.dependencies.
   */
  async function copyDependencies({ workspace, runDir, pythonPath, roots }) {
    const result = await runProcess(pythonPath, [DEPENDENCY_SCRIPT], {
      cwd: workspace,
      timeoutMs: 30_000,
      input: JSON.stringify({
        files: [path.join(runDir, FILE_NAMES.initial), path.join(runDir, FILE_NAMES.evaluator)],
        roots: roots.filter(Boolean),
      }),
    })
    if (!result.ok) {
      const why = String(result.stderr || result.stdout).trim().split('\n').pop() || 'unknown error'
      return { dependencies: [], notes: [`Dependency scan failed, no modules were copied: ${why.slice(0, 200)}`] }
    }
    let scanned = null
    try {
      scanned = JSON.parse(String(result.stdout).trim().split('\n').pop() || '{}')
    } catch {
      return { dependencies: [], notes: ['Dependency scan returned no JSON, no modules were copied'] }
    }
    const budget = { files: 0, bytes: 0, skipped: false }
    const dependencies = []
    const notes = []
    const copied = new Set()
    const realWorkspace = fs.realpathSync(workspace)
    for (const item of scanned.imports || []) {
      const resolved = item.resolved
      if (!resolved || item.stdlib) continue
      const relative = path.relative(resolved.root, resolved.path)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue
      if (relative === FILE_NAMES.initial || relative === FILE_NAMES.evaluator) continue
      if (copied.has(relative)) continue
      copied.add(relative)
      const files = []
      copyDependencyTree(resolved.path, path.join(runDir, relative), relative, budget, files)
      const sourceLabel = resolved.path.startsWith(realWorkspace + path.sep)
        ? path.relative(realWorkspace, resolved.path)
        : resolved.path
      for (const file of files) {
        dependencies.push({ ...file, module: item.name, source: sourceLabel })
      }
    }
    if (budget.skipped) {
      notes.push(`Dependencies exceed ${MAX_DEPENDENCY_FILES} files or ${MAX_DEPENDENCY_BYTES / 1024 / 1024} MB; remaining files were not copied`)
    }
    return { dependencies, notes }
  }

  async function prepare(args) {
    const workspace = path.resolve(String(args.workspace || ''))
    if (!fs.existsSync(workspace)) throw new Error(`Workspace does not exist: ${workspace}`)
    const title = String(args.title || '').trim()
    if (!title) throw new Error('Missing title')
    const goalStatement = String(args.goal || '').trim()
    if (!goalStatement) throw new Error('Missing goal (a statement of what to optimize)')
    const initialSource = readSourceFile(workspace, args.initialPath, 'initialPath')
    const evaluatorSource = readSourceFile(workspace, args.evaluatorPath, 'evaluatorPath')
    const initialInline = String(args.initialCode || '')
    const evaluatorInline = String(args.evaluatorCode || '')
    if (initialSource && initialInline.trim()) throw new Error('Give either initialCode or initialPath, not both')
    if (evaluatorSource && evaluatorInline.trim()) throw new Error('Give either evaluatorCode or evaluatorPath, not both')
    const initialCode = initialSource ? initialSource.text : initialInline
    const evaluatorCode = evaluatorSource ? evaluatorSource.text : evaluatorInline
    if (!initialCode.trim()) throw new Error('Missing initialCode or initialPath')
    if (!evaluatorCode.trim()) throw new Error('Missing evaluatorCode or evaluatorPath')
    let environment = null
    const configuredPython = readSettings().pythonPath
    if (args.pythonPath) {
      environment = await probeEnvironment(String(args.pythonPath))
    } else if (configuredPython) {
      environment = await probeEnvironment(configuredPython)
      if (!environment.ok) environment = (await detectEnvironment()).environment || environment
    } else {
      environment = (await detectEnvironment()).environment
    }
    if (!environment) throw new Error('No usable Python interpreter; pass pythonPath')
    const settings = readSettings()
    const maxIterations = Number.isFinite(Number(args.maxIterations))
      ? Math.max(1, Math.min(5000, Math.trunc(Number(args.maxIterations))))
      : settings.evolution.maxIterations
    const configText = buildConfig({
      baseText: args.configText ? String(args.configText) : null,
      maxIterations,
      llm: settings.llm,
      evolution: settings.evolution,
    })
    const run = createRun({
      workspace,
      title,
      goal: {
        statement: goalStatement,
        metricLabel: args.metricLabel ? String(args.metricLabel) : 'combined_score',
        targetScore: args.targetScore !== null && args.targetScore !== undefined
          && String(args.targetScore).trim() !== '' && Number.isFinite(Number(args.targetScore))
          ? Number(args.targetScore)
          : null,
      },
      initialCode,
      evaluatorCode,
      sources: {
        initial: initialSource ? { path: initialSource.path, sha256: initialSource.sha256 } : null,
        evaluator: evaluatorSource ? { path: evaluatorSource.path, sha256: evaluatorSource.sha256 } : null,
      },
      configText,
      planText: args.planText ? String(args.planText) : null,
      budget: { maxIterations },
      environment,
    })
    const { dependencies, notes } = await copyDependencies({
      workspace,
      runDir: run.runDir,
      pythonPath: environment.pythonPath,
      roots: [initialSource ? path.dirname(initialSource.absPath) : null, workspace],
    })
    if (dependencies.length) {
      run.dependencies = dependencies
      run.filesHash = filesHash(run.runDir, environment.pythonPath)
      saveRun(run.runDir, run)
      upsertIndex(indexEntry(run))
    }
    return {
      runId: run.runId,
      runDir: run.runDir,
      environment: { label: environment.label, ok: environment.ok, missing: environment.missing },
      sources: run.sources,
      dependencies: (run.dependencies || []).map(item => ({ path: item.path, module: item.module })),
      notes,
      next: 'Next call action=validate to run one self-check (ok/warn/fail, only fail blocks the run), then hand the run to the user for approval in the sidebar; files copied in from a path usually are not yet in an evolvable shape (missing EVOLVE-BLOCK, evaluator not returning combined_score), so edit the copy inside the run directory and validate again - the original files are never touched; workspace modules imported by the seed program have already been copied into the run directory, so copy any newly added imports or data files there too; when unsure how to write the seed program or evaluator, read the skill dsh-openevolve first; the evaluator receives a temporary copy of each candidate (program_path.parent is not the run directory), so locate dependencies and data relative to evaluator.py and, on failure, write error/feasible in the result instead of just returning a minimal score',
    }
  }

  /**
   * Re-run a self-check in the background after a save.
   *
   * `configure` / `saveCode` only write files to disk; the full self-check runs a smoke evaluation,
   * three bad-program probes, a duplicate evaluation and LLM authentication; on a slow evaluator
   * that is tens of seconds, so the save button must not wait: claim `validating` and the next poll shows "self-check running".
   */
  function revalidateInBackground(runId) {
    // Already running: note it and re-run once this round ends, or this change goes unchecked.
    if (validating.has(runId)) { recheckPending.add(runId); return }
    // Defer to the next tick so the save response goes out first.
    const deferred = new Promise(resolve => setTimeout(resolve, 0)).then(() => validate(runId))
    trackValidation(runId, deferred)
    deferred.catch((error) => {
      console.warn('[openevolve] background self-check failed', runId, error?.message || error)
    })
  }

  /** Self-checks of one run never overlap: while one is in flight, hand out the same promise. */
  function runValidation(runId) {
    const inflight = validating.get(runId)
    if (inflight) return inflight
    return trackValidation(runId, validate(runId))
  }

  function trackValidation(runId, promise) {
    validating.set(runId, promise)
    const finish = () => {
      if (validating.get(runId) === promise) validating.delete(runId)
      // Another save landed during the self-check: run once more against the latest files.
      if (recheckPending.delete(runId)) revalidateInBackground(runId)
    }
    promise.then(finish, finish)
    return promise
  }

  async function validate(runId) {
    const dir = requireDir(runId)
    const run = readRun(dir)
    const pythonPath = run.environment?.pythonPath
    if (!pythonPath) throw new Error('This run has no recorded interpreter; probe the environment first')
    const hashBefore = filesHash(dir, pythonPath)
    const report = await selfcheck(dir, pythonPath)
    const hashAfter = filesHash(dir, pythonPath)
    // Files changed again during the self-check: the report describes the old code and must not
    // be stamped onto new code. The caller (background recheck) runs once more on the latest files.
    if (hashBefore && hashAfter && hashBefore !== hashAfter) {
      throw new Error('Files changed during the self-check; this result is void')
    }
    run.filesHash = hashAfter
    run.validation = {
      at: nowIso(), ok: report.ok, checks: report.checks, hash: run.filesHash,
      codeHash: codeHash(dir, pythonPath),
    }
    if (run.status === 'draft' || run.status === 'validated') {
      run.status = report.ok ? 'awaiting_approval' : 'draft'
    }
    if (run.approval && run.approval.filesHash !== run.filesHash) {
      run.status = 'draft'
      run.approval = null
    }
    saveRun(dir, run)
    upsertIndex(indexEntry(run))
    return { runId, ok: report.ok, checks: report.checks, status: run.status }
  }

  async function approve(runId) {
    const dir = requireDir(runId)
    const run = readRun(dir)
    if (!run.validation?.ok) throw new Error('The self-check did not pass; cannot approve')
    const hash = filesHash(dir, run.environment?.pythonPath)
    if (!hash) throw new Error('Run files are incomplete; cannot approve')
    if (hash !== run.validation.hash) {
      run.status = 'draft'
      run.validation = null
      saveRun(dir, run)
      throw new Error('Files changed after the self-check; run the self-check again')
    }
    run.approval = {
      at: nowIso(), filesHash: hash, maxIterations: run.budget.maxIterations,
      codeHash: codeHash(dir, run.environment?.pythonPath),
    }
    run.filesHash = hash
    run.status = 'running'
    saveRun(dir, run)
    upsertIndex(indexEntry(run))
    return start(runId)
  }

  /**
   * Which iteration a checkpoint directory actually represents.
   *
   * Directory names are unreliable: when a run finishes its budget or ends early, OpenEvolve
   * stores a final checkpoint named after the iteration cap (budget 10 means checkpoint_10),
   * while the database may only reach iteration 6. Treating the name as progress would make a
   * resume compute "0 iterations left" and refuse to start, so look at the programs inside the
   * checkpoint first (each file carries iteration), then at best_program_info's iteration (its current_iteration is that same cap), and fall back to the directory name only last.
   */
  function checkpointIteration(dir, fallbackName) {
    let iterations = []
    try {
      const programs = path.join(dir, 'programs')
      for (const entry of fs.readdirSync(programs)) {
        if (!entry.endsWith('.json')) continue
        try {
          const record = JSON.parse(fs.readFileSync(path.join(programs, entry), 'utf8'))
          // The database writes iteration_found (iteration is the old field and may be absent).
          if (Number.isInteger(record.iteration_found)) iterations.push(record.iteration_found)
          else if (Number.isInteger(record.iteration)) iterations.push(record.iteration)
        } catch {
          /* Skip half-written files */
        }
      }
    } catch {
      iterations = []
    }
    if (iterations.length) return Math.max(...iterations)
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, 'best_program_info.json'), 'utf8'))
      if (Number.isInteger(info.iteration)) return info.iteration
      if (Number.isInteger(info.current_iteration)) return info.current_iteration
    } catch {
      /* Without info, fall back to the name */
    }
    return Number(fallbackName) || 0
  }

  /**
   * The most recent resumable checkpoint of this run: the largest n among
   * `openevolve_output/checkpoints/checkpoint_<n>`. Empty directories do not count: a checkpoint
   * creates its directory before writing files, and resuming a half-written one only yields an empty database.
   */
  function latestCheckpoint(runDir) {
    const root = path.join(runDir, 'openevolve_output', 'checkpoints')
    let entries
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      return null
    }
    let best = null
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = /^checkpoint_(\d+)$/.exec(entry.name)
      if (!match) continue
      const dir = path.join(root, entry.name)
      let files = 0
      try {
        files = fs.readdirSync(dir).length
      } catch {
        files = 0
      }
      if (!files) continue
      const named = Number(match[1])
      const iteration = checkpointIteration(dir, named)
      // On a tie take the higher name: the "final checkpoint" saved at the end is newer than the mid-run one.
      if (!best || iteration > best.iteration || (iteration === best.iteration && named > best.name)) {
        best = { iteration, path: dir, name: named }
      }
    }
    return best
  }

  /**
   * Re-approving the same run is a new attempt. The previous attempt's site must move out, or the
   * event stream, iterations and evolution tree would superimpose two attempts: seq keeps climbing,
   * the same iteration numbers appear twice, and the previous root node dangles in the tree. The old site is archived wholesale to
   * `.dsh/attempts/<timestamp>/`; it can still be reviewed on disk but no longer reaches the panel.
   */
  function archiveAttempt(dir, meta = {}) {
    const live = {
      events: path.join(dir, '.dsh', 'events.jsonl'),
      programs: path.join(dir, '.dsh', 'programs.jsonl'),
      status: path.join(dir, '.dsh', 'status.json'),
      output: path.join(dir, 'openevolve_output'),
    }
    const exists = file => fs.existsSync(file)
    const nonEmpty = file => exists(file) && fs.statSync(file).isFile() && fs.statSync(file).size > 0
    if (!nonEmpty(live.events) && !nonEmpty(live.programs) && !nonEmpty(live.status) && !exists(live.output)) return null
    const clock = new Date()
    const two = value => String(value).padStart(2, '0')
    const stamp = `${clock.getFullYear()}${two(clock.getMonth() + 1)}${two(clock.getDate())}-${two(clock.getHours())}${two(clock.getMinutes())}${two(clock.getSeconds())}`
    const target = path.join(dir, '.dsh', 'attempts', stamp)
    fs.mkdirSync(target, { recursive: true })
    for (const [key, name] of [['events', 'events.jsonl'], ['programs', 'programs.jsonl'], ['status', 'status.json']]) {
      if (exists(live[key])) fs.renameSync(live[key], path.join(target, name))
    }
    if (exists(live.output)) fs.renameSync(live.output, path.join(target, 'openevolve_output'))
    // The archive directory must explain itself: which attempt this was, why it moved, and
    // which iteration it stopped at. A bare pile of files becomes impossible to sort out later.
    let snapshot = null
    const runFile = path.join(dir, 'run.json')
    if (exists(runFile)) {
      try {
        fs.copyFileSync(runFile, path.join(target, 'run.json'))
        snapshot = JSON.parse(fs.readFileSync(runFile, 'utf8'))
      } catch (error) {
        snapshot = null
      }
    }
    const info = {
      archivedAt: nowIso(),
      kind: meta.kind || 'fresh-restart',
      reason: meta.reason || 'run again',
      checkpoint: meta.checkpoint || null,
      run: snapshot
        ? { runId: snapshot.runId, name: snapshot.name, status: snapshot.status, budget: snapshot.budget ?? null }
        : null,
    }
    try {
      fs.writeFileSync(path.join(target, 'attempt.json'), JSON.stringify(info, null, 2) + '\n')
    } catch (error) {
      // Failing to write the descriptor does not affect the run; events and programs are already moved safely.
    }
    return target
  }

  /**
   * Change the iteration count and checkpoint interval of "this run": both run.json and config.yaml are updated.
   *
   * These two numbers differ per task (5 iterations for a toy, hundreds to grind one metric), so
   * keeping them only in global settings means editing settings before every prepare.
   *
   * Only numbers change, never code, so the existing approval still holds: recompute the hashes that
   * bind approval and self-check to the new state. But if initial_program.py / evaluator.py already
   * differ from what was approved, the approval covered old code: void it and walk through self-check + approval again.
   */
  /**
   * Change the task title: touches only run.json's title (and the display name in the index),
   * never code, budget or approval. The title is a human-facing label, changeable at any time, including mid-run.
   */
  async function rename(runId, payload = {}) {
    const dir = requireDir(runId)
    const run = readRun(dir)
    const title = String(payload.title == null ? '' : payload.title).trim()
    if (!title) throw new Error('Title must not be empty')
    if (title.length > 120) throw new Error('Title may be at most 120 characters')
    const clash = readIndex().find(item => item.runId !== runId && String(item.title || '').trim() === title)
    if (clash) throw new Error(`A task named "${title}" already exists; pick another name` + (clash.runDir ? ` (${clash.runDir})` : ''))
    // Leave updatedAt alone: the left sidebar uses it for "time since last activity", and renaming must not look like a fresh run.
    run.title = title
    saveRun(dir, run)
    upsertIndex(indexEntry(run))
    return { runId, title }
  }

  async function configure(runId, options = {}) {
    const dir = requireDir(runId)
    const run = readRun(dir)
    if (children.has(runId) || pidAlive(run.lastRun?.pid)) {
      throw new Error('The run is in progress; stop it before changing parameters')
    }
    const settings = readSettings()
    const pythonPath = run.environment?.pythonPath
    const currentFloor = Number(run.budget?.maxIterations) || settings.evolution.maxIterations
    const currentInterval = run.tuning?.checkpointInterval ?? settings.evolution.checkpointInterval
    const whole = (value, fallback, low, high) => {
      if (value === undefined || value === null || value === '') return fallback
      const number = Math.trunc(Number(value))
      if (!Number.isFinite(number)) throw new Error('Iterations and the checkpoint interval must both be integers')
      return Math.max(low, Math.min(high, number))
    }
    const maxIterations = whole(options.maxIterations, currentFloor, 1, 5000)
    const checkpointInterval = whole(options.checkpointInterval, currentInterval, 0, 10000)
    // The target score is the "stop early once this score is reached" switch, not a config.yaml key:
    // OpenEvolve only honours it in controller.run(target_score=...), so it lives on run.json's goal,
    // is read by the sidecar and passed through. Empty = no target, run the full budget.
    // Number(null) === 0, so a naive check sees "target 0" and writing only iterations would also write a 0 target.
    const rawTarget = run.goal ? run.goal.targetScore : null
    const currentTarget = rawTarget !== null && rawTarget !== undefined && rawTarget !== ''
      && Number.isFinite(Number(rawTarget))
      ? Number(rawTarget)
      : null
    let targetScore = currentTarget
    if (options.targetScore !== undefined) {
      if (options.targetScore === null || String(options.targetScore).trim() === '') {
        targetScore = null
      } else {
        const number = Number(options.targetScore)
        if (!Number.isFinite(number)) throw new Error('The target score must be a number; leave it empty for no target')
        targetScore = number
      }
    }

    const configPath = path.join(dir, 'config.yaml')
    const previousConfig = fs.readFileSync(configPath, 'utf8')
    const configText = buildConfig({
      baseText: previousConfig,
      maxIterations,
      llm: settings.llm,
      evolution: { ...settings.evolution, checkpointInterval },
    })
    // Unchanged numbers do not count as a change: the UI greys out the button, but a direct tool call may send the same values anyway.
    const configChanged = configText !== previousConfig
    fs.writeFileSync(configPath, configText)
    run.budget = { ...(run.budget || {}), maxIterations }
    run.tuning = { ...(run.tuning || {}), checkpointInterval }
    run.goal = { ...(run.goal || {}), targetScore }

    const hash = filesHash(dir, pythonPath)
    const code = codeHash(dir, pythonPath)
    const approvalStillValid = Boolean(run.approval && code && run.approval.codeHash === code)
    if (run.approval && approvalStillValid) {
      run.approval = { ...run.approval, filesHash: hash, maxIterations, tunedAt: nowIso() }
    } else if (run.approval) {
      // The code changed: the approval covered a different program, and a new config must not sneak past it.
      run.approval = null
      run.status = 'draft'
    }
    if (run.validation && code && run.validation.codeHash === code && !configChanged) {
      run.validation = { ...run.validation, hash }
    } else if (run.validation) {
      // The config changed (iterations/interval/target all affect the checks), so the old result must not keep standing.
      run.validation = null
    }
    run.filesHash = hash
    saveRun(dir, run)
    upsertIndex(indexEntry(run))

    // The self-check goes to the background: it runs a smoke evaluation, three bad-program probes,
    // a duplicate evaluation and LLM authentication, tens of seconds on a slow evaluator. The save returns first and the UI follows overview.validating.
    if (pythonPath) revalidateInBackground(runId)
    const latest = readRun(dir)
    return {
      runId,
      budget: latest.budget,
      tuning: latest.tuning,
      goal: { targetScore: latest.goal ? latest.goal.targetScore ?? null : null },
      approval: Boolean(latest.approval),
      validated: Boolean(latest.validation && latest.validation.ok),
      validating: Boolean(pythonPath),
      needsApproval: !latest.approval,
      validation: null,
    }
  }

  /**
   * Edit code (seed program / evaluator).
   *
   * Code is part of the task definition, so changing it starts a new attempt: old checkpoints cannot
   * be reused (a different evaluator makes scores incomparable), and old events/programs must not mix
   * into the same tree, so archive the site wholesale, write the file, void the approval and self-check result, then re-run the self-check - the user only has to click "approve and start" again.
   */
  async function saveCode(runId, payload = {}) {
    const dir = requireDir(runId)
    const name = String(payload.name || '').trim()
    if (name !== FILE_NAMES.initial && name !== FILE_NAMES.evaluator) {
      throw new Error(`Only ${FILE_NAMES.initial} or ${FILE_NAMES.evaluator} may be edited`)
    }
    if (children.has(runId) || pidAlive(readRun(dir).lastRun?.pid)) {
      throw new Error('Code cannot change while the run is active; stop it first or wait for this round to end')
    }
    const text = typeof payload.text === 'string' ? payload.text : ''
    if (!text.trim()) throw new Error('Code must not be empty')
    if (name === FILE_NAMES.initial && !/EVOLVE-BLOCK/.test(text)) {
      throw new Error('The seed program must keep the EVOLVE-BLOCK-START / EVOLVE-BLOCK-END markers, or OpenEvolve cannot tell what to change')
    }
    // With no history (draft state) archiveAttempt returns null and invents no attempts directory.
    const archived = archiveAttempt(dir, { kind: 'code-edit', reason: `edit ${name}` })
    fs.writeFileSync(path.join(dir, name), text, 'utf8')
    const run = readRun(dir)
    run.approval = null
    run.validation = null
    run.filesHash = null
    run.status = 'draft'
    run.updatedAt = nowIso()
    if (archived) run.lastArchive = path.relative(dir, archived)
    saveRun(dir, run)
    upsertIndex(indexEntry(run))
    // Same as configure: return on write, run the full self-check in the background, UI watches validating.
    if (run.environment?.pythonPath) revalidateInBackground(runId)
    const latest = readRun(dir)
    return {
      runId,
      name,
      archived: archived ? path.relative(dir, archived) : null,
      status: latest.status,
      validated: Boolean(latest.validation && latest.validation.ok),
      validating: Boolean(run.environment?.pythonPath),
    }
  }

  async function start(runId, options = {}) {
    const dir = requireDir(runId)
    const run = readRun(dir)
    const resume = Boolean(options.resume)
    let archive = null
    if (!run.approval) throw new Error('Not approved by the user yet; click "approve and start" in the sidebar')
    const hash = filesHash(dir, run.environment?.pythonPath)
    if (hash !== run.approval.filesHash) throw new Error('Run files changed after approval; self-check and approve again')
    if (children.has(runId) || pidAlive(run.lastRun?.pid)) throw new Error('This run is already in progress')
    let checkpoint = null
    if (resume) {
      // Resuming must keep the site: checkpoints and events/programs append in place.
      const state = readRunState(dir).status
      if (runningPid(run, state)) throw new Error('This run is still in progress; stop it before resuming')
      const lifecycle = (state && state.status) || run.status
      // completed may resume too: a run that stopped early at its target score has a checkpoint,
      // and "it hit the target, push it a little further" is the most common reason to resume.
      if (lifecycle !== 'failed' && lifecycle !== 'stopped' && lifecycle !== 'completed') {
        throw new Error(`Only stopped or completed runs can continue from a checkpoint; this one is ${lifecycle}`)
      }
      checkpoint = latestCheckpoint(dir)
      if (!checkpoint) throw new Error('This run has no resumable checkpoint; start it again instead')
      // A resume runs only the remaining budget: with a budget of 6 and a checkpoint at iteration 6 that
      // means 0 iterations. Block it here so the user raises the iteration count first rather than clicking and watching it end at once.
      const remaining = (Number(run.budget?.maxIterations) || 0) - checkpoint.iteration
      if (remaining <= 0) {
        throw new Error(`The budget is exhausted (iteration ${checkpoint.iteration} is the cap); raise the iteration count in the right sidebar before resuming`)
      }
    } else {
      // Running again moves the previous site wholesale into .dsh/attempts/: events, programs, status
      // and openevolve_output (which holds the checkpoints). This must happen before the start, or the
      // new sidecar appends to the old directories and event sequence numbers and the evolution tree get tangled.
      archive = archiveAttempt(dir, { kind: 'fresh-restart', checkpoint: latestCheckpoint(dir) })
    }
    // lastError left by a failed round must be cleared here: it is persisted in run.json, and if left
    // there the UI would keep showing it as "the failure reason" while the new round runs.
    run.lastError = null
    const logFile = path.join(dir, '.dsh', 'sidecar.log')
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    const out = fs.openSync(logFile, 'a')
    const dotenv = run.workspace ? path.join(run.workspace, '.env') : null
    const env = { ...process.env, PYTHONUNBUFFERED: '1', ...llmEnv() }
    if (dotenv && fs.existsSync(dotenv)) env.OPENEVOLVE_DOTENV = dotenv
    const args = [SIDECAR_SCRIPT, dir]
    if (checkpoint) args.push('--resume', checkpoint.path)
    const child = spawn(run.environment.pythonPath, args, {
      cwd: dir,
      env,
      stdio: ['ignore', out, out],
      detached: false,
    })
    fs.closeSync(out)
    children.set(runId, child)
    run.status = 'running'
    run.lastArchive = archive ? path.relative(dir, archive) : null
    run.lastRun = {
      startedAt: nowIso(), finishedAt: null, pid: child.pid ?? null, exitCode: null, stopReason: null,
      resumedFrom: checkpoint ? { iteration: checkpoint.iteration, path: checkpoint.path } : null,
    }
    saveRun(dir, run)
    upsertIndex(indexEntry(run))
    child.on('exit', (code, signal) => {
      children.delete(runId)
      try {
        const latest = readRun(dir)
        const status = fs.existsSync(path.join(dir, '.dsh', 'status.json'))
          ? JSON.parse(fs.readFileSync(path.join(dir, '.dsh', 'status.json'), 'utf8'))
          : null
        latest.lastRun = {
          ...latest.lastRun,
          finishedAt: nowIso(),
          exitCode: typeof code === 'number' ? code : null,
          signal: signal ?? null,
          stopReason: status?.stopReason ?? null,
        }
        latest.lastBestScore = status?.best?.score ?? latest.lastBestScore ?? null
        if (status?.best) {
          const bestMetrics = status.best.metrics || {}
          // A failure sentinel score (like -1e6) is not a result: carry the reason and do not show it as a score in lists.
          latest.lastBestError = typeof bestMetrics.error === 'string'
            ? bestMetrics.error
            : bestMetrics.error != null ? 'The evaluator returned no score' : ''
          latest.lastBestFeasible = bestMetrics.feasible !== false
        }
        const sidecarStatus = status?.status
        latest.status = sidecarStatus === 'completed' ? 'completed'
          : sidecarStatus === 'failed' ? 'failed'
            : sidecarStatus === 'stopped' ? 'stopped'
              : code === 0 ? 'completed' : 'stopped'
        latest.lastError = status?.error ?? null
        saveRun(dir, latest)
        upsertIndex(indexEntry(latest))
      } catch {
        // A vanished run directory needs no exit bookkeeping.
      }
    })
    return { runId, status: 'running', pid: child.pid ?? null, log: logFile }
  }

  /**
   * Delete one run: drop it from the index and delete its directory.
   * Only directories shaped like "workspace evolution/runs/<id>" may be deleted, and any process must be stopped first.
   */
  async function remove(runId) {
    // Delete as much as possible: a missing directory, run.json or status.json is only skipped,
    // never allowed to abort the whole removal (common after a manual cleanup).
    const notes = []
    const entry = readIndex().find(item => item.runId === runId)
    const candidate = entry && entry.workspace
      ? path.join(entry.workspace, 'evolution', 'runs', runId)
      : runDirOf(runId)

    if (!candidate) {
      removeIndex(runId)
      return { runId, deleted: true, removedFromIndex: true, notes: ['No such record in the index; skipped'] }
    }

    const resolved = path.resolve(candidate)
    const runsRoot = entry && entry.workspace ? path.resolve(entry.workspace, 'evolution', 'runs') : null
    if (runsRoot && !resolved.startsWith(runsRoot + path.sep)) {
      throw new Error(`Refusing to delete a path outside the workspace run directories: ${resolved}`)
    }

    if (!fs.existsSync(resolved)) {
      removeIndex(runId)
      return {
        runId, deleted: true, removedFromIndex: true, missing: true, runDir: resolved,
        notes: [...notes, 'The run directory is already gone; removed it from the list only'],
      }
    }

    let run = null
    const runFile = path.join(resolved, 'run.json')
    if (fs.existsSync(runFile)) {
      try {
        run = readRun(resolved)
      } catch (error) {
        notes.push(`run.json cannot be read; skipping the run-status check: ${error.message}`)
      }
    } else {
      notes.push('The directory has no run.json; skipping the run-status check')
    }

    const statusFile = path.join(resolved, '.dsh', 'status.json')
    let status = null
    if (fs.existsSync(statusFile)) {
      try {
        status = JSON.parse(fs.readFileSync(statusFile, 'utf8'))
      } catch (error) {
        notes.push(`status.json cannot be read; skipping the run-status check: ${error.message}`)
      }
    }

    if (children.has(runId) || (run && runningPid(run, status))) {
      throw new Error('This run is still in progress; stop it before deleting')
    }

    // The archives (.dsh/attempts/) live inside the run directory and vanish with it; count them
    // into notes first so the user still knows how many attempts went away.
    const attempts = readAttempts(resolved).length
    try {
      fs.rmSync(resolved, { recursive: true, force: true })
    } catch (error) {
      notes.push(`The directory was not fully deleted: ${error.message}`)
    }
    if (attempts > 0) notes.push(`Deleted together with ${attempts} archived previous attempts`)

    removeIndex(runId)
    return { runId, deleted: true, removedFromIndex: true, runDir: resolved, notes }
  }

  async function stop(runId) {
    const dir = requireDir(runId)
    const run = readRun(dir)
    const pid = children.get(runId)?.pid ?? run.lastRun?.pid
    if (!pidAlive(pid)) {
      if (run.status === 'running') {
        run.status = 'stopped'
        saveRun(dir, run)
        upsertIndex(indexEntry(run))
      }
      return { runId, status: run.status, note: 'The process is already gone' }
    }
    process.kill(pid, 'SIGTERM')
    run.status = 'stopping'
    saveRun(dir, run)
    return { runId, status: 'stopping', pid }
  }

  async function environment(args) {
    if (args.pythonPath) return { environment: await probeEnvironment(String(args.pythonPath)), attempts: [] }
    return detectEnvironment()
  }

  /* ----------------------------------------------------------------- report */


  function failedProgram(program) {
    const metrics = program.metrics || {}
    return Boolean(metrics.error || metrics.feasible === false)
  }

  /** Plain line-wise LCS diff: the report only needs "what the best program changed relative to the seed". */
  function lineDiff(before, after, maxLines = 160) {
    const a = String(before ?? '').split('\n')
    const b = String(after ?? '').split('\n')
    if (a.length > 800 || b.length > 800) return { skipped: true, reason: 'File too long; no line diff generated' }
    const m = a.length
    const n = b.length
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    const lines = []
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        lines.push(` ${a[i]}`)
        i += 1
        j += 1
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        lines.push(`-${a[i]}`)
        i += 1
      } else {
        lines.push(`+${b[j]}`)
        j += 1
      }
    }
    while (i < m) { lines.push(`-${a[i]}`); i += 1 }
    while (j < n) { lines.push(`+${b[j]}`); j += 1 }
    const changed = lines.filter(line => line[0] !== ' ').length
    if (changed > maxLines) {
      return { skipped: false, truncated: true, changed, lines: lines.filter(line => line[0] !== ' ').slice(0, maxLines) }
    }
    return { skipped: false, truncated: false, changed, lines }
  }

  function readPlanText(dir) {
    try {
      const text = fs.readFileSync(path.join(dir, FILE_NAMES.plan), 'utf8').trim()
      return text ? { path: 'plan.md', text: text.slice(0, 6000) } : null
    } catch {
      return null
    }
  }

  /**
   * Report material for one run: what each iteration changed, how the score moved, which program became best, and how it ended up.
   *
   * Read-only and summary-only; it does not judge quality - writing the report is the model's job (see skill dsh-openevolve-report).
   * Every number the report needs comes from here, so nothing relies on memory or a re-run.
   */
  function buildReport(args) {
    let runId = String(args.runId || '').trim()
    if (!runId) {
      const entries = listRuns().filter(entry => !entry.missing)
      entries.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      if (!entries.length) throw new Error('No run to report on yet')
      runId = entries[0].runId
    }
    const dir = requireDir(runId)
    const run = readRun(dir)
    const status = readRunState(dir).status
    const { programs, hasRecords } = readPrograms(dir)
    const bestRead = readBest(dir)

    let best = status?.best ?? bestRead.best ?? null
    if (!best && bestRead.info) {
      const metrics = bestRead.info.metrics || {}
      best = {
        programId: bestRead.info.program_id || bestRead.info.id || null,
        score: typeof metrics.combined_score === 'number' ? metrics.combined_score : null,
        metrics,
        iterationFound: bestRead.info.iteration ?? null,
      }
    }

    // The status best carries only a score; fill in changes and iteration from the per-iteration records.
    if (best) {
      const record = programs.find(program => program.id === (best.programId || best.program_id))
      if (record) {
        best = {
          ...best,
          programId: record.id,
          score: typeof best.score === 'number' ? best.score : record.score,
          metrics: best.metrics && Object.keys(best.metrics).length ? best.metrics : record.metrics,
          iterationFound: best.iterationFound ?? record.iteration ?? null,
          changes: record.changes || '',
        }
      }
    }

    const ordered = programs.slice().sort((a, b) =>
      (Number(a.iteration) || 0) - (Number(b.iteration) || 0)
      || String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
    const initialProgram = ordered.find(program => Number(program.iteration) === 0) || ordered[0] || null
    const initialScore = initialProgram && typeof initialProgram.score === 'number' ? initialProgram.score : null

    const describe = program => String(program.changes || '').replace(/\s+/g, ' ').trim()
    const usableScore = program => typeof program.score === 'number' && Number.isFinite(program.score)

    // Parent/child links: the final best keeps only one lineage, and other branches never enter the final code even if they improved.
    const byId = new Map(ordered.map(program => [program.id, program]))
    const parentOf = program => (program.parentId ? byId.get(program.parentId) || null : null)
    const children = new Map()
    for (const program of ordered) {
      if (!program.parentId) continue
      if (!children.has(program.parentId)) children.set(program.parentId, [])
      children.get(program.parentId).push(program.id)
    }
    const descendantCount = id => {
      let total = 0
      const stack = [...(children.get(id) || [])]
      const seen = new Set()
      while (stack.length > 0) {
        const next = stack.pop()
        if (seen.has(next)) continue
        seen.add(next)
        total += 1
        stack.push(...(children.get(next) || []))
      }
      return total
    }
    const ancestors = new Set()
    const lineage = []
    if (best && best.programId) {
      let cursor = byId.get(best.programId) || null
      const guard = new Set()
      while (cursor && !guard.has(cursor.id)) {
        guard.add(cursor.id)
        ancestors.add(cursor.id)
        lineage.unshift({
          programId: cursor.id,
          iteration: Number(cursor.iteration) || 0,
          score: usableScore(cursor) ? cursor.score : null,
          changes: describe(cursor).slice(0, 200) || '(no change description recorded)',
        })
        cursor = parentOf(cursor)
      }
    }
    // The best program's lineage can run to hundreds of links: keep only the ends and the few largest single-iteration jumps.
    let lineageView = lineage
    let lineageNote = ''
    if (lineage.length > 30) {
      const picked = new Map()
      for (const item of lineage.slice(0, 3)) picked.set(item.programId, item)
      for (const item of lineage.slice(-6)) picked.set(item.programId, item)
      const jumps = []
      for (let index = 1; index < lineage.length; index += 1) {
        const before = lineage[index - 1].score
        const after = lineage[index].score
        if (before !== null && after !== null) jumps.push({ item: lineage[index], delta: after - before })
      }
      for (const jump of jumps.sort((a, b) => b.delta - a.delta).slice(0, 10)) picked.set(jump.item.programId, jump.item)
      lineageView = [...picked.values()].sort((a, b) => a.iteration - b.iteration)
      lineageNote = `The final best program's lineage has ${lineage.length} links; lineage lists only ${lineageView.length} (both ends plus the largest single-iteration jumps)`
    }

    // Per-iteration trace: one row per iteration holding "best score this round, did it set a record", so 200 iterations give 200 rows.
    const byIteration = new Map()
    for (const program of ordered) {
      const iteration = Number(program.iteration) || 0
      if (!byIteration.has(iteration)) byIteration.set(iteration, [])
      byIteration.get(iteration).push(program)
    }
    const iterationKeys = [...byIteration.keys()].sort((a, b) => a - b)
    const trace = []
    const records = []
    let runningBest = null
    for (const iteration of iterationKeys) {
      const group = byIteration.get(iteration)
      const bestHere = group
        .filter(program => usableScore(program) && !failedProgram(program))
        .sort((a, b) => b.score - a.score)[0] || null
      let newBest = null
      if (bestHere && runningBest === null) {
        runningBest = bestHere.score
      } else if (bestHere && bestHere.score > runningBest) {
        newBest = {
          programId: bestHere.id,
          score: bestHere.score,
          delta: Number((bestHere.score - runningBest).toFixed(6)),
          changes: describe(bestHere).slice(0, 240) || '(no change description recorded)',
        }
        const parent = parentOf(bestHere)
        records.push({
          iteration,
          ...newBest,
          parentId: parent ? parent.id : null,
          parentChanges: parent ? describe(parent).slice(0, 200) || '(no change description recorded)' : null,
          onBestPath: ancestors.has(bestHere.id),
          descendants: descendantCount(bestHere.id),
        })
        runningBest = bestHere.score
      }
      trace.push({
        iteration,
        bestScore: bestHere ? bestHere.score : null,
        attemptsTotal: group.length,
        failedCount: group.filter(failedProgram).length,
        newBest: newBest ? newBest.programId : null,
      })
    }

    // The same idea may be tried repeatedly (similarly worded changes fall into one direction); one entry per direction is enough for the report.
    const normalize = text => String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 12)
    const directions = new Map()
    for (const program of ordered) {
      if ((Number(program.iteration) || 0) === 0) continue
      const text = describe(program)
      if (!text) continue
      const key = normalize(text) || '(unspecified)'
      if (!directions.has(key)) {
        directions.set(key, { label: text, attempts: 0, failed: 0, iterations: [], bestScore: null, bestProgramId: null, onBestPath: false })
      }
      const bucket = directions.get(key)
      bucket.attempts += 1
      bucket.onBestPath = bucket.onBestPath || ancestors.has(program.id)
      bucket.failed += failedProgram(program) ? 1 : 0
      bucket.iterations.push(Number(program.iteration) || 0)
      if (text.length > bucket.label.length) bucket.label = text
      if (!failedProgram(program) && usableScore(program) && (bucket.bestScore === null || program.score > bucket.bestScore)) {
        bucket.bestScore = program.score
        bucket.bestProgramId = program.id
      }
    }
    const directionList = [...directions.values()].map(bucket => ({
      label: bucket.label.slice(0, 240),
      attempts: bucket.attempts,
      failed: bucket.failed,
      iterations: `${Math.min(...bucket.iterations)}–${Math.max(...bucket.iterations)}`,
      bestScore: bucket.bestScore,
      bestProgramId: bucket.bestProgramId,
      brokeRecord: records.some(record => record.programId === bucket.bestProgramId),
      onBestPath: bucket.onBestPath,
    })).sort((a, b) => Number(b.brokeRecord) - Number(a.brokeRecord) || b.attempts - a.attempts)

    // Failed attempts: the report needs a few distinct failure mechanisms, not every occurrence.
    const failures = []
    const seenFailure = new Set()
    for (const program of ordered) {
      if (!failedProgram(program)) continue
      const key = normalize(describe(program)) || `score:${program.score}`
      if (seenFailure.has(key)) continue
      seenFailure.add(key)
      failures.push({
        programId: program.id,
        iteration: Number(program.iteration) || 0,
        score: usableScore(program) ? program.score : null,
        changes: describe(program).slice(0, 240) || '(no change description recorded)',
        error: typeof program.metrics?.error === 'string' ? program.metrics.error.slice(0, 400) : null,
        feasible: program.metrics?.feasible ?? null,
      })
      if (failures.length >= 8) break
    }

    // Plateaus: several iterations in a row without a record mean this search direction has topped out.
    const plateaus = []
    let plateauStart = null
    for (let index = 1; index < trace.length; index += 1) {
      const previous = trace[index - 1].bestScore
      const current = trace[index].bestScore
      const same = current !== null && previous !== null && Math.abs(current - previous) < 1e-12
      if (same && plateauStart === null) plateauStart = trace[index - 1].iteration
      if (!same && plateauStart !== null) {
        if (trace[index - 1].iteration - plateauStart + 1 >= 3) {
          plateaus.push({ from: plateauStart, to: trace[index - 1].iteration, bestScore: previous })
        }
        plateauStart = null
      }
    }
    if (plateauStart !== null) {
      const lastIteration = trace[trace.length - 1].iteration
      if (lastIteration - plateauStart + 1 >= 3) {
        plateaus.push({ from: plateauStart, to: lastIteration, bestScore: trace[trace.length - 1].bestScore })
      }
    }

    // Records are often broken hundreds of times: keep both ends and the largest jumps; the report needs no per-event list.
    const RECORD_LIMIT = 24
    let recordViews = records
    let recordNote = ''
    if (records.length > RECORD_LIMIT) {
      const picked = new Map()
      for (const record of records.slice(0, 3)) picked.set(record.programId, record)
      for (const record of records.slice(-6)) picked.set(record.programId, record)
      for (const record of records.filter(item => item.delta !== null).sort((a, b) => b.delta - a.delta).slice(0, 8)) {
        picked.set(record.programId, record)
      }
      recordViews = [...picked.values()].sort((a, b) => a.iteration - b.iteration)
      recordNote = `The record was broken ${records.length} times; records lists only ${recordViews.length} (both ends plus the largest jumps)`
    }

    // With many iterations the trace is sampled, but every record-breaking iteration is kept.
    const traceLimit = 300
    const compactTrace = trace.length <= traceLimit
      ? trace
      : trace.filter((row, index) => row.newBest || index % Math.ceil(trace.length / traceLimit) === 0)

    const { events } = readEvents(dir, 0)
    const skipped = events
      .filter(event => event.type === 'round_skipped')
      .map(event => ({ iteration: event.iteration ?? null, reason: event.reason || '' }))

    let initialCode = null
    try {
      initialCode = fs.readFileSync(path.join(dir, FILE_NAMES.initial), 'utf8')
    } catch {
      initialCode = null
    }
    const diff = initialCode && bestRead.code ? lineDiff(initialCode, bestRead.code) : null

    const validation = run.validation
      ? {
        ok: Boolean(run.validation.ok),
        warnings: Number(run.validation.warnings) || 0,
        failures: (run.validation.checks || [])
          .filter(check => check.level === 'fail')
          .map(check => ({ id: check.id, detail: check.detail })),
      }
      : null

    const bestScore = best && typeof best.score === 'number' ? best.score : null
    const target = run.goal ? run.goal.targetScore ?? null : null
    const notes = []
    if (!hasRecords) notes.push('No per-iteration records (.dsh/programs.jsonl is empty); the report can only rely on the final result')
    if (best && failedProgram(best)) notes.push('The best program carries error/feasible=false and cannot count as a real improvement')
    if (status?.status === 'running') notes.push('The run is still in progress; this report is only the current state')
    if (diff && diff.truncated) notes.push(`The line diff keeps only the first ${160} changed lines (${diff.changed} in total)`)
    if (diff && diff.skipped) notes.push(diff.reason)
    if (compactTrace.length < trace.length) notes.push(`Too many iterations; trace keeps ${compactTrace.length} rows (including every record-breaking iteration)`)
    if (recordNote) notes.push(recordNote)
    if (lineageNote) notes.push(lineageNote)

    return {
      runId,
      title: run.title,
      status: run.status,
      sidecarStatus: status?.status ?? null,
      workspace: run.workspace,
      runDir: dir,
      goal: run.goal ?? null,
      budget: run.budget ?? null,
      timing: {
        startedAt: run.lastRun?.startedAt ?? null,
        finishedAt: run.lastRun?.finishedAt ?? null,
        updatedAt: run.updatedAt ?? null,
      },
      initial: {
        programId: initialProgram?.id ?? null,
        score: initialScore,
        changes: String(initialProgram?.changes || '').trim().slice(0, 400) || null,
      },
      best: best
        ? {
          programId: best.programId ?? null,
          score: bestScore,
          failed: failedProgram(best),
          error: best?.metrics?.error ?? null,
          metrics: best?.metrics ?? null,
          iterationFound: best?.iterationFound ?? null,
          changes: String(best?.changes || '').trim().slice(0, 600) || null,
        }
        : null,
      trace: compactTrace,
      records: recordViews,
      lineage: lineageView,
      directions: directionList.slice(0, 10),
      failures,
      plateaus,
      stats: {
        rounds: iterationKeys.length,
        attempts: programs.length,
        recordBreaks: records.length,
        offPathRecords: records.filter(record => !record.onBestPath).length,
        failed: programs.filter(failedProgram).length,
        directions: directions.size,
        initialScore,
        bestScore,
        improvement: initialScore !== null && bestScore !== null && !(best && failedProgram(best))
          ? Number((bestScore - initialScore).toFixed(6))
          : null,
      },
      skipped,
      diff,
      validation,
      plan: readPlanText(dir),
      outcome: {
        initialScore,
        bestScore,
        bestUsable: Boolean(best) && !failedProgram(best),
        targetScore: target,
        improvement: initialScore !== null && bestScore !== null && !(best && failedProgram(best))
          ? Number((bestScore - initialScore).toFixed(6))
          : null,
        targetReached: target !== null && bestScore !== null && !(best && failedProgram(best))
          ? bestScore >= target
          : null,
        progress: status?.progress ?? null,
        stopReason: status?.stopReason ?? run.lastRun?.stopReason ?? null,
        error: status?.error ?? run.lastError ?? null,
      },
      artifacts: {
        bestProgram: path.join(dir, 'openevolve_output', 'best', 'best_program.py'),
        runJson: path.join(dir, 'run.json'),
        programs: path.join(dir, '.dsh', 'programs.jsonl'),
        events: path.join(dir, '.dsh', 'events.jsonl'),
      },
      notes,
    }
  }

  async function dispatch(action, args) {
    switch (action) {
      case 'environment': return environment(args)
      case 'prepare': return prepare(args)
      case 'validate': return runValidation(String(args.runId || ''))
      case 'start': return start(String(args.runId || ''))
      case 'resume': {
        const runId = String(args.runId || '')
        if (!runId) throw new Error('resume needs runId')
        return start(runId, { resume: true })
      }
      case 'configure': {
        const runId = String(args.runId || '')
        if (!runId) throw new Error('configure needs runId')
        return configure(runId, args)
      }
      case 'rename': {
        const runId = String(args.runId || '')
        if (!runId) throw new Error('rename needs runId')
        return rename(runId, args)
      }
      case 'stop': return stop(String(args.runId || ''))
      case 'list': return { runs: listRuns() }
      case 'report': return buildReport(args)
      case 'status': {
        const dir = requireDir(String(args.runId || ''))
        return overview(dir, args.afterSeq || 0)
      }
      default:
        throw new Error(`Unknown action: ${action} (available: environment/prepare/validate/start/resume/configure/rename/stop/list/status/report)`)
    }
  }

  /* ----------------------------------------------------------------- routes */

  function decodeSegment(segment) {
    try {
      return decodeURIComponent(segment)
    } catch {
      return segment
    }
  }

  const handler = async (req, res) => {
    const rejection = connection()?.requestRejection?.(req)
    if (rejection) {
      res.statusCode = rejection
      res.end()
      return
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const segments = url.pathname
      .slice(ROUTE_PREFIX.length)
      .split('/')
      .filter(Boolean)
      .map(decodeSegment)
    const method = (req.method || 'GET').toUpperCase()
    try {
      if (method === 'GET' && segments.length === 0) {
        sendJson(res, 200, { runs: listRuns(), environment: rememberedEnvironment() })
        return
      }
      if (segments[0] === 'settings') {
        if (method === 'GET') {
          sendJson(res, 200, { settings: publicSettings() })
          return
        }
        if (method === 'POST') {
          const body = await readBody(req)
          if (!body) {
            sendJson(res, 400, { error: 'Request body is not a JSON object, or is too large' })
            return
          }
          saveSettings(body)
          sendJson(res, 200, { settings: publicSettings() })
          return
        }
      }
      // Probe every candidate interpreter at once so the UI can fill a dropdown; unprobeable ones are returned too, marked with what they lack.
      if (method === 'GET' && segments.length === 1 && segments[0] === 'environments') {
        const configured = readSettings().pythonPath
        const candidates = candidateInterpreters()
        const probed = await Promise.all(candidates.map(candidate => probeEnvironment(candidate)))
        sendJson(res, 200, {
          configured,
          settingsPath: settingsPath(),
          environments: probed.map(item => ({
            pythonPath: item.pythonPath,
            label: item.label,
            pythonVersion: item.pythonVersion,
            openevolveVersion: item.openevolveVersion,
            ok: item.ok,
            missing: item.missing,
            error: item.error || null,
          })),
        })
        return
      }
      if (method === 'GET' && segments.length === 1 && segments[0] === 'runs') {
        sendJson(res, 200, { runs: listRuns() })
        return
      }
      if (method === 'GET' && segments[0] === 'runs' && segments[1]) {
        const dir = requireDir(segments[1])
        const tail = segments[2]
        if (!tail) {
          sendJson(res, 200, overview(dir, url.searchParams.get('afterSeq')))
          return
        }
        if (tail === 'events') {
          sendJson(res, 200, readEvents(dir, Number(url.searchParams.get('afterSeq')) || 0))
          return
        }
        if (tail === 'attempts') {
          sendJson(res, 200, { attempts: readAttempts(dir) })
          return
        }
        if (tail === 'best') {
          sendJson(res, 200, readBest(dir))
          return
        }
        if (tail === 'programs') {
          const programId = segments[3]
          if (programId) {
            const record = readProgram(dir, programId)
            sendJson(res, record ? 200 : 404, record || { error: `Program ${programId} not found` })
            return
          }
          const { programs, hasRecords } = readPrograms(dir)
          sendJson(res, 200, { programs, hasRecords })
          return
        }
        if (tail === 'file') {
          const name = url.searchParams.get('name') || FILE_NAMES.initial
          sendJson(res, 200, { name, text: readRunFile(dir, name) })
          return
        }
        sendJson(res, 404, { error: `Unknown resource ${tail}` })
        return
      }
      if (method === 'POST' && segments[0] === 'runs' && segments[1] && segments[2] === 'file') {
        const body = await readBody(req)
        if (!body) {
          sendJson(res, 400, { error: 'Request body is not a JSON object, or is too large' })
          return
        }
        sendJson(res, 200, await saveCode(segments[1], body))
        return
      }
      if (method === 'POST' && segments[0] === 'runs' && segments[1] && segments[2] === 'action') {
        const body = await readBody(req)
        if (!body) {
          sendJson(res, 400, { error: 'Request body is not a JSON object, or is too large' })
          return
        }
        const runId = segments[1]
        const action = String(body.action || '')
        if (action === 'approve') {
          sendJson(res, 200, await approve(runId))
          return
        }
        if (action === 'validate') {
          sendJson(res, 200, await runValidation(runId))
          return
        }
        if (action === 'configure') {
          sendJson(res, 200, await configure(runId, body))
          return
        }
        if (action === 'rename') {
          sendJson(res, 200, await rename(runId, body))
          return
        }
        if (action === 'start' || action === 'stop' || action === 'resume') {
          sendJson(res, 200, await dispatch(action, { runId }))
          return
        }
        if (action === 'delete') {
          sendJson(res, 200, await remove(runId))
          return
        }
        sendJson(res, 400, { error: `Unknown action ${action} (available: validate/approve/start/resume/configure/rename/stop/delete)` })
        return
      }
      sendJson(res, 404, { error: `Unknown endpoint ${method} ${url.pathname}` })
    } catch (error) {
      sendJson(res, 400, { error: error?.message || String(error) })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }), 'openevolve: evolve route')

  /* ------------------------------------------------------------------ skill */

  /**
   * Both skills occupy a single permanent line in the catalog:
   * - read `dsh-openevolve` before writing the seed program and evaluator;
   * - read `dsh-openevolve-report` when the run ends and a summary is due.
   */
  const skillDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'skill')
  const SKILLS = [
    {
      name: 'dsh-openevolve',
      file: 'SKILL.md',
      description:
        'Read before writing the seed program and evaluator: how to reuse code already in the workspace, which part to mark as EVOLVE-BLOCK, how to design combined_score so it has gradient, and which invalid candidates the evaluator must handle.',
    },
    {
      name: 'dsh-openevolve-report',
      file: 'report.md',
      description:
        'Read when an evolution run has ended and a summary or report is due: how to turn action=report material into the problem background, the evolution approach, the ideas tried, the winning idea and the final outcome.',
    },
  ]
  ctx.effect(() => {
    const skills = typeof ctx.get === 'function' ? ctx.get('skills') : null
    if (!skills || typeof skills.register !== 'function') return () => {}
    const disposers = []
    for (const item of SKILLS) {
      let content = ''
      try {
        content = fs.readFileSync(path.join(skillDir, item.file), 'utf8')
      } catch {
        continue
      }
      const dispose = skills.register({
        name: item.name,
        description: item.description,
        content,
        source: 'bundled',
        resourceBase: { kind: 'directory', path: skillDir },
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'openevolve: skills')

  /* ------------------------------------------------------------------- tool */

  /** Model-facing JSON Schema built from the compact per-property spec below. */
  function jsonSchemaParameters(spec) {
    const properties = {}
    const required = []
    for (const [key, value] of Object.entries(spec)) {
      const { required: isRequired, ...schema } = value
      properties[key] = schema
      if (isRequired) required.push(key)
    }
    const parameters = { type: 'object', properties, additionalProperties: false }
    if (required.length > 0) parameters.required = required
    return parameters
  }

  ctx.effect(() => ctx.tools.register({
    name: 'openevolve',
    description: [
      'dsh-openevolve is the evolution plugin for DeepSeek Harness (DSH): it provides an "Evolution" panel in the sidebar where a program in a chosen project is repeatedly mutated, re-evaluated and selected under LLM control (the engine underneath is OpenEvolve), and when the run ends the better program is written into openevolve_output/best/best_program.py. It suits optimization tasks that have a clear scoring function and need many iterations of search.',
      'For real tasks use action=prepare: the seed program is the program to optimize, passed either as initialPath (a file in the project) or initialCode (inline source), and it must contain EVOLVE-BLOCK markers (add them to the run copy if missing); the evaluator is the script that scores it, workspace names the project directory to evolve, and maxIterations sets the iteration count. Prefer reusing implementations already present in the workspace for these two pieces and add only what is missing; do not rewrite from scratch by default. Workspace modules imported by the seed program are copied into the run directory by prepare, and any dependencies or data files added later must be copied there too. When information is incomplete, ask with ask_user_question instead of making assumptions for the user; when the algorithm spans several files and no single evolution block can be delimited, state the limitation and the possible fixes first. action=validate runs the self-check (fail blocks the run, warn only warns). Before writing these two pieces, call skill({name:"dsh-openevolve"}) to read the authoring rules. The task content is decided by the project; the plugin provides no example to start from.',
      'Following the division of labour for DSH plugins, the tool only creates tasks, self-checks, and then handles list/status/configure/rename/stop/resume/report; starting must be approved by the user in person in the sidebar "Evolution" panel - the tool cannot approve on their behalf and never starts a run by itself.',
      'After the run ends, use action=report to fetch the per-iteration changes, the score trend and the final result; before writing the evolution summary, call skill({name:"dsh-openevolve-report"}) and write from the report material rather than filling in numbers from memory.',
      'Whether to use it depends on the task: when one computation gives the answer it can be skipped; it fits best when many rounds of mutation and search are needed.',
    ].join(' '),
    parameters: jsonSchemaParameters({
      action: {
        type: 'string',
        required: true,
        description: 'environment probes interpreters / prepare creates a run (use this for real tasks) / validate runs the self-check / start starts it / resume continues from a checkpoint / configure changes the iteration count, checkpoint interval and target score of this run / rename changes the run title (with title) / stop stops it / list lists runs / status views one run / report gathers all the material for one run (read-only; call it before writing a summary)',
      },
      workspace: { type: 'string', description: 'For prepare: absolute path of the target workspace; the run directory is written under its evolution/runs/' },
      title: { type: 'string', description: 'For prepare: a one-line title for this evolution; for rename: the new title' },
      goal: { type: 'string', description: 'For prepare: the optimization goal and its acceptance criteria (written into run.json and shown on the panel)' },
      metricLabel: { type: 'string', description: 'For prepare: the target metric name, combined_score by default' },
      targetScore: { type: 'number', description: 'For prepare / configure: the target score that ends the run early once reached; optional. Passing null to configure clears the target (run the full iteration budget)' },
      maxIterations: { type: 'number', description: 'For prepare / configure: iteration budget (usually differs per task; pass it explicitly, and when omitted prepare uses the built-in default of 50)' },
      pythonPath: { type: 'string', description: 'Absolute path of the interpreter to run with; when omitted it probes conda llm, homebrew and the system python in turn' },
      initialCode: { type: 'string', description: 'For prepare: full source of the seed program (mutually exclusive with initialPath); it must end up containing EVOLVE-BLOCK-START/END' },
      initialPath: { type: 'string', description: 'For prepare: workspace-relative path of the seed program (mutually exclusive with initialCode); the plugin copies it into the run directory. When markers are missing, edit the copy and validate again; the original file is left alone' },
      evaluatorCode: { type: 'string', description: 'For prepare: full evaluator.py source (mutually exclusive with evaluatorPath); it must implement evaluate(program_path) and return a dict containing combined_score' },
      evaluatorPath: { type: 'string', description: 'For prepare: workspace-relative path of the evaluator (mutually exclusive with evaluatorCode); the plugin copies it into the run directory' },
      configText: { type: 'string', description: 'For prepare: optional base config.yaml; the model and iteration settings from the plugin override its llm and max_iterations' },
      planText: { type: 'string', description: 'For prepare: optional plan.md, a plan description written for the user' },
      runId: { type: 'string', description: 'For validate/start/resume/configure/stop/status/report: the run id; when omitted, report uses the most recent run' },
      checkpointInterval: { type: 'number', description: 'For configure: the checkpoint interval of this run, in iterations; 0 = automatic, half the budget' },
      afterSeq: { type: 'number', description: 'For status: return only new events with seq greater than this' },
    }),
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? null, null, 2) }],
    },
    async execute(args) {
      return dispatch(String(args.action || ''), args || {})
    },
  }), 'openevolve: tool')
}
