# dsh-openevolve

**English** | [简体中文](README.zh-CN.md)

Run OpenEvolve evolutionary search inside DeepSeek Harness (DSH). The agent prepares the
seed program and evaluator; once the twelve pre-flight checks pass and the run is
approved, a local sidecar starts it. The **Evolution** page lists runs and best programs,
and the side panel shows iteration progress, best score, islands, and the event stream.
Evolutionary search is token-intensive; read [Token usage](#token-usage) before starting a
long run.

Package id: `@deepdarksorrow/dsh-openevolve`.

## Install

Install it as a DSH plugin bundle through DSH's plugin manager: point it at this
directory as a local bundle, or at the published Git repository. It declares a
`dsh.bundle.patch` that registers the host plugin, and `dsh.client` loads the sidebar UI.
After enabling it, the **Evolution** (`进化`) page appears in the sidebar.

This release targets DSH `0.4.0-rc.1` and later 0.4 releases (`engines.dsh:
^0.4.0-rc.1`). The plugin route now uses DSH's route-level `auth: 'required'`
policy instead of the removed `connection.requestRejection` hook.

## Language

The plugin follows DSH's global language (**Settings → General → Language**) and has no
language setting of its own.

- Runtime UI copy is registered under the `openevolve` locale namespace in
  `lib/client.js`: `ZH_DICTIONARY` holds static labels, `ZH_TEMPLATE_DICTIONARY` holds
  `{0}`-style templates, and `ZH_EXTRA` / `ZH_EXTRA_TEMPLATES` hold longer notices. The
  English dictionary is generated from the same keys, so the English source strings are
  the keys.
- Plugin-card metadata lives in `locale/zh.json` and `locale/en.json`; DSH picks the file
  that matches the active language.
- Switching the language re-renders labels, status, buttons and notices without a reload.
  Sidecar/Python output and raw logs stay in English for debugging.

To add a string, call `t('English source')` (or `tt` for interpolated text), add the
Chinese value to the matching dictionary, and keep placeholders identical in both
languages.

## What it does

1. You ask for an evolution task. The agent writes `initial_program.py`, `evaluator.py`,
   and a `config.yaml` into `evolution/runs/<runId>/` in your workspace and confirms
   them with you.
2. `validate` runs twelve pre-flight checks with three levels (ok / warn / fail; only fail
   blocks) — files, syntax, EVOLVE markers (paired, non-empty), interpreter dependencies,
   evaluator contract (the result must carry `combined_score`), dependencies and
   environment (local modules must sit in the run directory, third-party packages must
   import in the evolution interpreter), config, smoke evaluation, bad-input robustness,
   repeatability, score sanity, and LLM authentication (an authenticated `GET /models`
   probe, so a wrong key fails in about a second instead of after every round has retried
   four times). The three behavioural checks exist to catch, before a run starts, the
   failures that otherwise only show up after five wasted rounds: an evaluator that raises
   on malformed candidates, a score that jitters between runs, and a seed score that is
   not a finite number or already meets the target. The first two cost one extra
   evaluation each and are skipped (and said so) when the seed already evaluates slowly.
3. You approve the run in the right sidebar. Nothing starts without that approval, and
   the approval is bound to a hash of the run's files (including any dependency modules
   `prepare` copied in) plus the interpreter.
4. A Python sidecar drives OpenEvolve in-process and writes one status snapshot per
   second plus an append-only event log. The right sidebar shows the live iteration,
   score, best program, islands, and event stream; the left **Evolution** page lists every
   run and its details.

## Token usage

Evolutionary search is token-intensive. Every iteration asks the model to propose changes
with a prompt that includes the current program; hundreds of iterations therefore mean
at least hundreds of large requests, and a run can consume millions of tokens and
significant API spend. The exact cost depends on the model, the size of the code and
prompts, the iteration budget, and how many requests OpenEvolve makes per iteration.

The plugin's budget is counted in iterations, not tokens, and it imposes no token or cost
ceiling. Start with a small `maxIterations` (for example 5–20, plus a `targetScore` when
you have one), confirm that one iteration costs what you expect, and raise the budget
only then. API usage is billed by your model provider; this plugin does not meter or bill
it.

## Writing the seed and evaluator

Before writing them, the skill's first rule is to ask rather than guess: which file, which block,
what "better" means, and how many rounds — asked through DSH's own `ask_user_question`, with
options and a recommended default, not as a wall of open questions. Skipped questions are not
re-asked; the default is written into `plan.md` as an assumption.

The rules for those two files — which lines the `EVOLVE-BLOCK` should wrap, why the
metric must be named `combined_score`, how to keep the score climbable, what a broken
candidate must not do to the evaluator — ship as a skill, `skill/SKILL.md`, registered
through `ctx.skills` as `dsh-openevolve`. Only the one-line catalog entry is resident;
the body loads when the model calls `skill({name:"dsh-openevolve"})`, which the tool
description and `prepare`'s `next` both point at. Nothing about it is repeated in an
always-on system prompt.

One rule matters enough to repeat here: OpenEvolve evaluates a **temporary copy** of each
candidate (`openevolve/evaluator.py:286`), so `program_path.parent` is not the run
directory. Locate dependencies and data from `Path(__file__).resolve().parent` (the
evaluator's own directory), and return `error` / `feasible: false` for unusable programs
instead of only a lowest-score sentinel — the self-check runs candidates the same way and
treats a seed that reports an error as unusable.

Saving a run's parameters or code writes the files and returns; the full self-check then
runs in the background (the sidebar shows a "Re-running self-check..." notice, translated into the active language)
instead of holding the save button for the tens of seconds a slow evaluator needs.

## Writing the run report

After a run finishes, `openevolve({action: "report"})` (read-only) returns everything a
report needs, already collapsed so 200 rounds do not produce 200 paragraphs: a one-line
per-round `trace`, the few `records` that actually beat the running best, `directions`
(attempts with similar `changes` text merged into one line of approach), `failures`
deduplicated by failure mechanism with the `error` text, and `plateaus` (runs of three or
more rounds without a new best). Each record carries its parent (`parentId`,
`parentChanges`), whether it is on the final best's ancestor chain (`onBestPath`) and how
many descendants continued from it, plus a `lineage` array from the seed to the final best
— so a score improvement that never made it into the final code can be reported as exactly
that. It also carries a line diff of the best program against the seed, skipped rounds and
why, the validation summary, `plan.md`, and the final `initialScore → bestScore` with the
stop reason. With no `runId` it takes the most recent run.

The writing rules live in the second bundled skill, `dsh-openevolve-report`: five sections
(problem background, evolution approach, attempts, best approach, final result) plus the
citation rules — numbers come from `report`, failed attempts are reported too, and a best
program whose evaluation failed is not an improvement.

## Requirements

- The interpreter used for evolution must import `openevolve` (plus `openai`, `pyyaml`,
  `numpy`, `tqdm`, `dacite`). The plugin does not bundle OpenEvolve: it only calls the
  public entry points (`load_config`, `OpenEvolve`) plus object fields OpenEvolve already
  exposes, and every such touch lives in `python/adapters.py`. Point the plugin at an
  interpreter where the official OpenEvolve **0.4.x** is installed and left unmodified
  (the adapter also accepts 0.3.x), for example a conda env named `llm`:
  `/path/to/conda/envs/llm/bin/python` after `pip install /path/to/cloned/openevolve`.
- An API key in the workspace `.env` as `DEEPSEEK_API_KEY`. OpenEvolve 0.4.x resolves
  `${DEEPSEEK_API_KEY}` from the process environment only, so the plugin loads that
  file itself (`adapters.apply_dotenv`) before starting OpenEvolve and before the
  self-check — the key never lands in YAML or logs.
- The plugin ships no seed examples. `prepare` takes the initial program and evaluator
  either as paths to files in the workspace (`initialPath` / `evaluatorPath`) or as inline
  source (`initialCode` / `evaluatorCode`), so no task shape is assumed up front.

## Files it writes

Only under `<workspace>/evolution/runs/<runId>/` (the run's own directory), plus plugin
state under `$DSH_PROFILE_DIR/openevolve/`:

- `index.json` — the run index. Falls back to `$HOME/.dsh/openevolve` when
  `DSH_PROFILE_DIR` is unset.
- `settings.json` — profile settings. The API key is stored with mode `0600` and is
  never sent back to the client (only a masked hint is).
- `environment.json` — the last probed interpreter.

No session events are added: the run directory is the source of truth, so history
survives a restart.

## Per-run budget, checkpoint interval and target score

Iteration budget, checkpoint interval and target score are not profile settings: they change per task
(a puzzle needs 5 rounds, a hard metric a few hundred). They live on the run: the right-hand
"current evolution" pane edits them through `POST /evolve/runs/:id/action` with
`{action: "configure", maxIterations, checkpointInterval, targetScore}`. The host rewrites
`config.yaml` (budget / interval) and `run.json` (plus `goal.targetScore`; OpenEvolve has no
config key for the target — the sidecar passes it to `controller.run(target_score=...)`), and re-binds the existing approval to the new config hash as long as
`initial_program.py` and `evaluator.py` are byte-identical to what the user approved;
otherwise the approval is dropped and self-check + approval have to run again. An empty
`targetScore` clears the target (run the full budget); a run that stopped early because it
reached the target can still resume, and a resume whose best already passed the target
ignores it for that attempt.

## Checkpoints and resume

OpenEvolve writes a whole-database checkpoint every `checkpoint_interval`
iterations (default: half the budget) under
`<run>/openevolve_output/checkpoints/checkpoint_<n>/`. A run that `failed` or was
`stopped` can be resumed from the newest one: the sidecar is launched as
`evo_sidecar.py <run_dir> --resume <checkpoint_dir>` and only spends the budget
that is left (budget 5, checkpoint at 4 -> one more iteration), seeding `seen`
from `programs.jsonl` so already-recorded programs are not written twice.
Resuming keeps the attempt's events/programs in place and emits `run_resumed`;
starting fresh archives them under `.dsh/attempts/` instead.

Progress is read from the programs a checkpoint holds (`iteration_found`), never
from its directory name: the final checkpoint is named after the budget
(`checkpoint_10` when only six rounds ran), and with parallel evolution iteration
5 can finish before iteration 4, leaving `metadata.json`'s `last_iteration`
behind the database. Before resuming, the sidecar rewrites `last_iteration` to
the highest `iteration_found` in the checkpoint (keeping
`metadata.json.resume-backup`) so already-finished rounds are not generated a
second time.

The checkpoint cannot cover rounds that finished *after* it was written: stopping
a five-round run whose newest checkpoint is round 4 leaves round 5 only in
`programs.jsonl`. Resuming regenerates that round, so the sidecar first moves
those records into `.dsh/attempts/<stamp>-orphaned-rounds/` and emits
`resume_pruned` — after the resumed round is generated, every iteration appears
exactly once in the tree.

## Editing the task code

`initial_program.py` and `evaluator.py` belong to the task, not to a run in progress, so they
live on the task page (the detail pane you get by clicking a run in the left list), not in the
right-hand monitor.

- Before the first start both files are expanded and editable; saving calls
  `POST /evolve/runs/<id>/file` with `{name, text}`.
- Only `initial_program.py` and `evaluator.py` can be written, and the initial program must keep
  its `EVOLVE-BLOCK-START` / `EVOLVE-BLOCK-END` markers.
- Saving rewrites the file, drops the approval and the self-check report, puts the run back to
  `draft`, and re-runs the self-check. If the run has already been started, the previous attempt
  (events, programs, checkpoints, logs) is archived to `.dsh/attempts/<stamp>/` first — the old
  checkpoint can no longer be resumed, because the evaluator changed.
- While a run is alive the pane is read-only.

## License

MIT. See [LICENSE](LICENSE).

## Third-party software

This plugin depends on [OpenEvolve](https://github.com/codelion/openevolve), which is
licensed under Apache-2.0. OpenEvolve is **not** bundled with or modified by this plugin;
it must be installed separately in the evolution interpreter. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
