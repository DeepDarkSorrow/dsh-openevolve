/**
 * Talking to the interpreter that will actually run the evolution.
 *
 * Nothing here trusts a candidate interpreter: each capability is a separate
 * probe whose output is parsed as JSON, and a probe that cannot even start is
 * reported as such instead of throwing.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { indexDirectory, readJson, writeJsonAtomic } from './store.js'
import { DEFAULT_EVOLUTION, llmEnv, readSettings } from './settings.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pythonDir = path.join(here, '..', 'python')

export const PROBE_SCRIPT = path.join(pythonDir, 'probe.py')
export const SELFCHECK_SCRIPT = path.join(pythonDir, 'selfcheck.py')
export const SIDECAR_SCRIPT = path.join(pythonDir, 'evo_sidecar.py')

/** Common conda / pyenv roots; every environment under an envs directory counts as a candidate interpreter. */
function interpreterRoots() {
  const home = process.env.HOME || ''
  return [
    '/opt/anaconda3',
    '/opt/miniconda3',
    '/opt/homebrew/anaconda3',
    '/opt/homebrew/Caskroom/miniconda/base',
    '/usr/local/Caskroom/miniconda/base',
    path.join(home, 'anaconda3'),
    path.join(home, 'miniconda3'),
    path.join(home, 'miniforge3'),
    path.join(home, 'mambaforge'),
    path.join(home, '.conda'),
  ].filter(Boolean)
}

function* pythonUnder(binDir) {
  for (const name of ['python', 'python3']) {
    const candidate = path.join(binDir, name)
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) yield candidate
    } catch {
      /* Skip directories that cannot be read */
    }
  }
}

/**
 * Interpreters that actually exist on this machine, deduplicated and ordered "configured >
 * conda envs > pyenv > system". Only real files are listed, so the UI never shows a ghost path.
 */
export function candidateInterpreters() {
  const found = []
  const seen = new Set()
  const add = candidate => {
    if (!candidate) return
    try {
      const real = fs.realpathSync(candidate)
      if (seen.has(real)) return
      seen.add(real)
    } catch {
      return
    }
    found.push(candidate)
  }

  const configured = readSettings().pythonPath
  if (configured) add(configured)

  for (const root of interpreterRoots()) {
    // Interpreter of the root environment
    for (const candidate of pythonUnder(path.join(root, 'bin'))) add(candidate)
    // Each named environment
    let names = []
    try {
      names = fs.readdirSync(path.join(root, 'envs'))
    } catch {
      names = []
    }
    // Probe llm first (usually the one the user wants), then the rest by name
    names.sort((a, b) => (a === 'llm' ? -1 : b === 'llm' ? 1 : a.localeCompare(b)))
    for (const name of names) {
      for (const candidate of pythonUnder(path.join(root, 'envs', name, 'bin'))) add(candidate)
    }
  }

  const home = process.env.HOME || ''
  let pyenvVersions = []
  try {
    pyenvVersions = fs.readdirSync(path.join(home, '.pyenv', 'versions'))
  } catch {
    pyenvVersions = []
  }
  for (const name of pyenvVersions) {
    for (const candidate of pythonUnder(path.join(home, '.pyenv', 'versions', name, 'bin'))) add(candidate)
  }

  for (const candidate of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']) add(candidate)
  return found
}

/** Deprecated compatibility export: interpreter discovery happens in `detectEnvironment()`. */
export const CANDIDATE_INTERPRETERS = []

/** `{ ok, code, stdout, stderr }` for one finished child process. */
export function runProcess(executable, args, { cwd, env, timeoutMs = 120_000, input } = {}) {
  return new Promise(resolve => {
    const child = execFile(
      executable,
      args,
      {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error && typeof error.code === 'number' ? error.code : error ? -1 : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        })
      },
    )
    if (input !== undefined && child.stdin) {
      child.stdin.end(input)
    }
  })
}

function lastJsonLine(text) {
  const lines = String(text || '').trim().split('\n').reverse()
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      return JSON.parse(trimmed)
    } catch {
      // Not the report line; keep looking upwards.
    }
  }
  return null
}

/** The environment-file pointer reads back the most recent successful probe. */
export function rememberedEnvironment() {
  return readJson(path.join(indexDirectory(), 'environment.json'), null)
}

export function rememberEnvironment(environment) {
  try {
    writeJsonAtomic(path.join(indexDirectory(), 'environment.json'), environment)
  } catch {
    // The memo is a convenience only; an unwritable profile must not fail the probe.
  }
}

/** Probe one interpreter; returns the stored environment shape. */
export async function probeEnvironment(pythonPath) {
  const probedAt = new Date().toISOString()
  const result = await runProcess(pythonPath, [PROBE_SCRIPT], { timeoutMs: 60_000 })
  const report = result.ok ? lastJsonLine(result.stdout) : null
  if (!report) {
    return {
      pythonPath,
      pythonVersion: null,
      label: path.basename(path.dirname(path.dirname(pythonPath))) || pythonPath,
      openevolveVersion: null,
      openevolveRoot: null,
      probedAt,
      ok: false,
      missing: ['python'],
      error: (result.stderr || result.stdout || 'Could not start the interpreter').trim().slice(-800),
    }
  }
  const missing = Array.isArray(report.missing) ? report.missing : []
  const environment = {
    pythonPath: report.executable || pythonPath,
    pythonVersion: report.pythonVersion || null,
    label: condaLabel(report.executable || pythonPath),
    openevolveVersion: report.openevolve?.version || null,
    openevolveRoot: report.openevolve?.root || null,
    probedAt,
    ok: missing.length === 0,
    missing,
    packages: report.packages || {},
    error: report.openevolve?.error || null,
  }
  rememberEnvironment(environment)
  return environment
}

function condaLabel(executable) {
  const parts = String(executable || '').split(path.sep)
  const envs = parts.lastIndexOf('envs')
  if (envs >= 0 && parts[envs + 1]) return parts[envs + 1]
  const bin = parts.lastIndexOf('bin')
  if (bin > 0 && parts[bin - 1]) {
    const name = parts[bin - 1]
    return /^(anaconda|miniconda|miniforge|mambaforge)/i.test(name) ? `${name} base` : name
  }
  return path.basename(path.dirname(executable || '')) || 'python'
}

/** Probe the first candidate that reports a complete environment. */
export async function detectEnvironment() {
  const attempts = []
  for (const candidate of candidateInterpreters()) {
    if (!candidate || !fs.existsSync(candidate)) continue
    const environment = await probeEnvironment(candidate)
    attempts.push(environment)
    if (environment.ok) return { environment, attempts }
  }
  return { environment: attempts[0] || null, attempts }
}

/** Run the twelve pre-flight checks with the run's own interpreter. */
export async function selfcheck(runDir, pythonPath) {
  // config.py only looks at $OPENEVOLVE_DOTENV, ./.env and the package parent's .env;
  // the self-check runs with cwd set to the run directory, so point it at the workspace .env explicitly or the key is not found.
  const env = { PYTHONDONTWRITEBYTECODE: '1', ...llmEnv() }
  try {
    const run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'))
    const dotenv = path.join(run.workspace || '', '.env')
    if (run.workspace && fs.existsSync(dotenv)) env.OPENEVOLVE_DOTENV = dotenv
  } catch {
    /* A missing or corrupt run.json is reported by selfcheck.py itself */
  }
  const result = await runProcess(pythonPath, [SELFCHECK_SCRIPT, runDir], {
    cwd: runDir,
    env,
    timeoutMs: 300_000,
  })
  const report = lastJsonLine(result.stdout)
  if (report) return report
  return {
    ok: false,
    checks: [{
      id: 'launch',
      label: 'Script launch',
      ok: false,
      detail: (result.stderr || result.stdout || 'The self-check script produced no output').trim().slice(-800),
    }],
  }
}

/**
 * The `llm:` block written into config.yaml. api_key is always the `${DEEPSEEK_API_KEY}`
 * placeholder; the real key travels through the environment (config files get copied, archived and shown to others).
 */
function llmBlock(llm) {
  const model = (llm && llm.primaryModel) || 'deepseek-flash'
  const apiBase = (llm && llm.apiBase) || 'https://api.deepseek.com'
  const temperature = Number.isFinite(Number(llm && llm.temperature)) ? Number(llm.temperature) : 0.7
  const maxTokens = Number.isFinite(Number(llm && llm.maxTokens)) ? Math.trunc(Number(llm.maxTokens)) : 65536
  const reasoning = (llm && llm.reasoningEffort) || ''
  // A reasoning model can burn 20k-27k completion tokens on one code generation (seven or
  // eight tenths of it reasoning). At a 32768 budget, a full reasoning run returns empty content or a half
  // code block and the worker only says "No valid code found in response", so default to 64k.
  const lines = [
    'llm:',
    `  primary_model: "${model}"`,
    '  primary_model_weight: 1.0',
    `  api_base: "${apiBase}"`,
    '  api_key: "${DEEPSEEK_API_KEY}"',
    `  temperature: ${temperature}`,
    '  top_p: 0.95',
    `  max_tokens: ${maxTokens}`,
    '  timeout: 600',
  ]
  if (reasoning) lines.push(`  reasoning_effort: "${reasoning}"`)
  return lines.join('\n')
}

/** Replace one top-level `key:` block (header line plus indented body). */
function replaceBlock(text, key, replacement) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => new RegExp(`^${key}:`).test(line))
  if (start < 0) return `${text.replace(/\s*$/, '')}\n\n${replacement}\n`
  let end = start + 1
  while (end < lines.length && (lines[end].startsWith(' ') || lines[end].startsWith('\t') || lines[end].trim() === '')) {
    end += 1
  }
  return [...lines.slice(0, start), replacement, ...lines.slice(end)].join('\n')
}

function setScalar(text, key, value) {
  const pattern = new RegExp(`^${key}:.*$`, 'm')
  if (pattern.test(text)) return text.replace(pattern, `${key}: ${value}`)
  return `${text.replace(/\s*$/, '')}\n${key}: ${value}\n`
}

/** Set or insert a `  key: value` line inside a `section:` block (append the whole block when it is missing). */
function setNested(text, section, key, value) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => new RegExp(`^${section}:`).test(line))
  const rendered = `  ${key}: ${value}`
  if (start < 0) {
    return `${text.replace(/\s*$/, '')}\n\n${section}:\n${rendered}\n`
  }
  let end = start + 1
  while (end < lines.length && (lines[end].startsWith(' ') || lines[end].startsWith('\t') || lines[end].trim() === '')) {
    end += 1
  }
  const pattern = new RegExp(`^\\s+${key}:.*$`)
  for (let index = start + 1; index < end; index += 1) {
    if (pattern.test(lines[index])) {
      lines[index] = rendered
      return lines.join('\n')
    }
  }
  lines.splice(end, 0, rendered)
  return lines.join('\n')
}

/**
 * The config a prepared run gets: the user's/example's structure with this
 * machine's model, key reference, and the knobs exposed in the settings panes
 * substituted in. Everything else is left exactly as the template had it.
 */
export function buildConfig({ baseText, maxIterations, llm, evolution }) {
  const evo = { ...DEFAULT_EVOLUTION, ...(evolution || {}) }
  const budget = Number.isFinite(Number(maxIterations)) ? Math.trunc(Number(maxIterations)) : evo.maxIterations
  let text = baseText && baseText.trim()
    ? baseText
    : [
      'max_iterations: 50',
      'checkpoint_interval: 10',
      'log_level: "INFO"',
      '',
      'database:',
      '  population_size: 50',
      '  archive_size: 25',
      '  num_islands: 3',
      '',
      'evaluator:',
      '  timeout: 60',
      '  cascade_evaluation: false',
      '  parallel_evaluations: 2',
      '',
      'diff_based_evolution: true',
    ].join('\n')
  text = replaceBlock(text, 'llm', llmBlock(llm || readSettings().llm))
  text = setScalar(text, 'max_iterations', budget)
  // OpenEvolve 0.4.x accepts only 10000-character candidates by default, while a full
  // program rewrite easily exceeds ten thousand characters; upstream's config_phase_2.yaml uses 100000, so match it.
  text = setScalar(text, 'max_code_length', evo.maxCodeLength)
  text = setScalar(text, 'diff_based_evolution', evo.diffBased ? 'true' : 'false')
  // 0 means automatic: half the budget (at least 1 iteration). Otherwise a 3-iteration budget
  // with the default interval of 100 would write no checkpoint at all, making resume impossible.
  const checkpoint = evo.checkpointInterval > 0
    ? evo.checkpointInterval
    : Math.max(1, Math.floor(budget / 2))
  text = setScalar(text, 'checkpoint_interval', checkpoint)
  text = setNested(text, 'database', 'num_islands', evo.numIslands)
  text = setNested(text, 'database', 'population_size', evo.populationSize)
  text = setNested(text, 'evaluator', 'timeout', evo.evaluatorTimeout)
  text = setNested(text, 'evaluator', 'parallel_evaluations', evo.parallelEvaluations)
  // Cascade is always off: the seed program and evaluator are written on the fly by the LLM
  // and have no evaluate_stage1/2, so enabling it silently degrades to single-stage evaluation and gives a false impression of saving time.
  text = setNested(text, 'evaluator', 'cascade_evaluation', 'false')
  return text
}
