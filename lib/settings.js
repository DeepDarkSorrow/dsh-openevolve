/**
 * Plugin-level settings: LLM endpoint, evolution defaults, and the default interpreter.
 *
 * Stored as `$DSH_PROFILE_DIR/openevolve/settings.json` (next to index.json), never inside a run
 * directory: those are shown to the user and archived, so a secret must not travel with them.
 * For the UI, apiKey becomes `apiKeySet` plus a tail hint; plaintext stays in the host.
 */

import fs from 'node:fs'
import path from 'node:path'

import { indexDirectory, readJson, writeJsonAtomic } from './store.js'

export const DEFAULT_SETTINGS = {
  llm: {
    apiBase: 'https://api.deepseek.com',
    apiKey: '',
    primaryModel: 'deepseek-flash',
    temperature: 0.7,
    maxTokens: 65536,
    reasoningEffort: '',
  },
  // OpenEvolve has a whole set of its own options (Config/DatabaseConfig/
  // EvaluatorConfig/PromptConfig/EvolutionTraceConfig in config.py). Only the small set
  // that clearly changes results and that a non-expert still dares to tune lives here;
  // everything else keeps OpenEvolve's default or is hand-edited in the generated config.yaml.
  evolution: {
    // Iterations and checkpointInterval are not on the settings page: they change per run (right sidebar "current evolution" -> configure).
    // The value here is only the fallback when prepare does not pass an iteration count.
    maxIterations: 50,
    numIslands: 4,
    populationSize: 60,
    parallelEvaluations: 4,
    evaluatorTimeout: 60,     // evaluator.timeout, in seconds
    maxCodeLength: 100000,    // 0.4.x defaults to 10000; a full rewrite easily runs past ten thousand characters
    checkpointInterval: 0,    // 0 = automatic (half the budget, at least 1)
    diffBased: true,
  },
  pythonPath: '',
}

export const DEFAULT_EVOLUTION = DEFAULT_SETTINGS.evolution

export function settingsPath() {
  return path.join(indexDirectory(), 'settings.json')
}

function int(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : fallback
}

function normalise(raw) {
  const llm = { ...DEFAULT_SETTINGS.llm, ...((raw && raw.llm) || {}) }
  const ev = { ...DEFAULT_SETTINGS.evolution, ...((raw && raw.evolution) || {}) }
  return {
    llm: {
      apiBase: String(llm.apiBase || DEFAULT_SETTINGS.llm.apiBase).trim(),
      apiKey: String(llm.apiKey || ''),
      primaryModel: String(llm.primaryModel || DEFAULT_SETTINGS.llm.primaryModel).trim(),
      temperature: Number.isFinite(Number(llm.temperature)) ? Number(llm.temperature) : DEFAULT_SETTINGS.llm.temperature,
      maxTokens: Number.isFinite(Number(llm.maxTokens)) ? Math.trunc(Number(llm.maxTokens)) : DEFAULT_SETTINGS.llm.maxTokens,
      reasoningEffort: String(llm.reasoningEffort || ''),
    },
    evolution: {
      maxIterations: int(ev.maxIterations, DEFAULT_SETTINGS.evolution.maxIterations),
      numIslands: int(ev.numIslands, DEFAULT_SETTINGS.evolution.numIslands),
      populationSize: int(ev.populationSize, DEFAULT_SETTINGS.evolution.populationSize),
      parallelEvaluations: int(ev.parallelEvaluations, DEFAULT_SETTINGS.evolution.parallelEvaluations),
      evaluatorTimeout: int(ev.evaluatorTimeout, DEFAULT_SETTINGS.evolution.evaluatorTimeout),
      maxCodeLength: int(ev.maxCodeLength, DEFAULT_SETTINGS.evolution.maxCodeLength),
      checkpointInterval: int(ev.checkpointInterval, DEFAULT_SETTINGS.evolution.checkpointInterval),
      diffBased: ev.diffBased === undefined ? DEFAULT_SETTINGS.evolution.diffBased : Boolean(ev.diffBased),
    },
    pythonPath: String((raw && raw.pythonPath) || ''),
  }
}

/** Plaintext settings (including apiKey), used only inside the host. */
export function readSettings() {
  try {
    return normalise(readJson(settingsPath(), null))
  } catch {
    return normalise(null)
  }
}

/** The UI-facing version: the key reduces to "whether one is stored" plus the last four characters. */
export function publicSettings() {
  const settings = readSettings()
  const key = settings.llm.apiKey
  const { apiKey, ...rest } = settings.llm
  return {
    ...settings,
    llm: {
      ...rest,
      apiKeySet: Boolean(key),
      apiKeyHint: key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : key ? 'stored' : '',
    },
    path: settingsPath(),
  }
}

function check(patch) {
  const llmPatch = (patch && patch.llm) || {}
  if (llmPatch.apiBase !== undefined) {
    const value = String(llmPatch.apiBase || '').trim()
    if (value && !/^https?:\/\//i.test(value)) throw new Error('API Base must start with http:// or https://')
  }
  if (llmPatch.primaryModel !== undefined && !String(llmPatch.primaryModel || '').trim()) {
    throw new Error('Model name must not be empty')
  }
  if (llmPatch.temperature !== undefined) {
    const value = Number(llmPatch.temperature)
    if (!Number.isFinite(value) || value < 0 || value > 2) throw new Error('temperature must be between 0 and 2')
  }
  if (llmPatch.maxTokens !== undefined) {
    const value = Number(llmPatch.maxTokens)
    if (!Number.isFinite(value) || value < 1024 || value > 1_000_000) throw new Error('max_tokens must be between 1024 and 1000000')
  }
  const evPatch = (patch && patch.evolution) || {}
  const ranges = {
    maxIterations: [1, 5000, 'default iterations'],
    numIslands: [1, 16, 'islands'],
    populationSize: [5, 10000, 'population limit'],
    parallelEvaluations: [1, 32, 'parallel evaluations'],
    evaluatorTimeout: [5, 3600, 'evaluation timeout'],
    maxCodeLength: [1000, 1_000_000, 'code length limit'],
    checkpointInterval: [0, 10000, 'checkpoint interval'],
  }
  for (const [key, [low, high, label]] of Object.entries(ranges)) {
    if (evPatch[key] === undefined) continue
    const value = Number(evPatch[key])
    if (!Number.isFinite(value) || value < low || value > high) {
      throw new Error(`${label} must be between ${low} and ${high}`)
    }
  }
  if (patch && patch.pythonPath !== undefined) {
    const value = String(patch.pythonPath || '').trim()
    if (value && !path.isAbsolute(value)) throw new Error('Interpreter path must be absolute')
  }
}

/**
 * Merging save: only the fields passed in change.
 * An empty `apiKey` string clears it; omitting it keeps the current value (the UI never sees plaintext, so it cannot send it back).
 */
export function saveSettings(patch) {
  check(patch)
  const current = readSettings()
  const llmPatch = (patch && patch.llm) || {}
  const next = normalise({
    pythonPath: patch && patch.pythonPath !== undefined ? String(patch.pythonPath).trim() : current.pythonPath,
    llm: {
      ...current.llm,
      ...(llmPatch.apiBase !== undefined ? { apiBase: String(llmPatch.apiBase).trim() } : {}),
      ...(llmPatch.apiKey !== undefined ? { apiKey: String(llmPatch.apiKey) } : {}),
      ...(llmPatch.primaryModel !== undefined ? { primaryModel: String(llmPatch.primaryModel).trim() } : {}),
      ...(llmPatch.temperature !== undefined ? { temperature: Number(llmPatch.temperature) } : {}),
      ...(llmPatch.maxTokens !== undefined ? { maxTokens: Math.trunc(Number(llmPatch.maxTokens)) } : {}),
      ...(llmPatch.reasoningEffort !== undefined ? { reasoningEffort: String(llmPatch.reasoningEffort) } : {}),
    },
    evolution: { ...current.evolution, ...((patch && patch.evolution) || {}) },
  })
  const target = settingsPath()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  writeJsonAtomic(target, next)
  try {
    // Contains a plaintext secret: readable and writable by the current user only.
    fs.chmodSync(target, 0o600)
  } catch {
    /* A filesystem without chmod support must not block the save */
  }
  return next
}

/** Environment for the sidecar/self-check: inject the key when settings hold one, otherwise leave it to the workspace .env. */
export function llmEnv() {
  const settings = readSettings()
  const env = {}
  if (settings.llm.apiKey) env.DEEPSEEK_API_KEY = settings.llm.apiKey
  return env
}
