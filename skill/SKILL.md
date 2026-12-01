# dsh-openevolve: Writing Rules for the Seed Program and Evaluator

This plugin hands `initial_program.py` and `evaluator.py` to OpenEvolve for multiple rounds of mutation and selection. The quality of these two files determines the quality of the whole run: if the block markers are wrong, edits land on unrelated code; if the score is not continuous, selection degenerates into random search; if the evaluator does not handle invalid candidates, time is burned on retries. Run `validate` first after writing them; it covers most problems that can be judged mechanically.

## Inventory the workspace first, then decide whether to write from scratch

The seed program and the evaluator should preferentially come from the user's existing project. Before writing anything, inspect the workspace:

1. Read the `README`, entry scripts, `scripts/`, `benchmarks/`, `eval/`, `tests/`, and CI configuration, and find the files that already have the ability to "run one program and compute a metric."
2. Decide which category each candidate file falls into:
   - **Usable directly as the evaluator**: an existing script or function can compute the metric for a candidate program. In that case write only the adapter layer: `evaluate(program_path)` calls it, parses the output, and maps it to `combined_score`; use `subprocess.run(..., timeout=...)` to bound the candidate program's runtime. Do not rewrite the algorithm inside it.
   - **Usable after small changes**: it lacks EVOLVE-BLOCK, its metric is 0/1 or not additive, or it can only evaluate the full dataset. Change only the parts that block evolution (mark the block, add penalty terms, support sampled evaluation), and keep the original logic and calling convention.
   - **Unusable**: it depends on an online service, interactive input, or manual annotation, a single evaluation takes minutes, or the result is nondeterministic. Explain why to the user, then write a new one.
3. The same applies to the seed program: when the user already has an implementation, copy it into the run directory and mark the mutable part as the block; do not rewrite it in your own style. The run directory holds a copy, so edits do not affect the user's original file.
4. Reusing an existing implementation is likewise bound by the "Seed program" section: if that implementation is already close to optimal, you still need to switch to an earlier, rougher version.
5. When using the user's files, state the source and the changes in `plan.md` (`Source: <path> (used directly / adapted from <path>: <changes>)`), and explain in one or two sentences in your reply: which file you used, which spots you changed, and why. The user will not dig through the run directory, so this explanation appears only once, in the reply.
6. When asking the user, list the candidates you found, for example "The workspace has `a.py` and `b.sh`; both can evaluate, which one should I use?", rather than asking vaguely how the evaluator should be written.

### Copy first, then edit the copy

`prepare`'s `initialPath` / `evaluatorPath` accept a relative path inside the workspace, and the plugin copies it verbatim to `evolution/runs/<runId>/`. Use a path only when the file is already in the workspace; the order of changes is "copy → edit the copy → validate again":

1. When the file is already in the workspace, call `prepare` with the path directly; do not read it out and rewrite it as inline text first: adding EVOLVE-BLOCK only takes inserting two lines, and resending the whole file both wastes tokens and easily loses details in the copying.
2. When only one file is usable and the other must be written from scratch, the two forms can be mixed: `initialPath` + `evaluatorCode`, or `initialCode` + `evaluatorPath`. Write the from-scratch file per the later sections of this document and inline it directly; there is no need to put it in the workspace first and then pass a path. When both must be written from scratch, inline both as usual.
3. The copied file lives in the run directory; edit it with ordinary editing tools: add `# EVOLVE-BLOCK-START` / `# EVOLVE-BLOCK-END`, change the evaluator's return value to a dict containing `combined_score`, and add a timeout to the candidate program's execution. The user's original file stays untouched; the file inlined in step 2 is already the final version and does not need this step.
4. After editing, run `validate` again: it recomputes the hash from the current on-disk content and reruns the twelve checks; previous approvals are automatically invalidated, and the user must confirm again.

Do not do it the other way around (edit the original file first, then copy): the self-check, approval, and evaluation all target the copy in the run directory; editing the original makes what the user sees inconsistent with what actually runs, and also pollutes the user's repository.

### Dependencies get copied by `prepare`

The imports of the seed program and the evaluator determine which other files end up in the run directory:

1. `prepare` statically parses the imports of both sources and copies the local modules resolved in the workspace into the run directory at the same relative position: `import helper` yields `helper.py`, and `import pkg` yields the whole `pkg/`. The directory containing the source file takes precedence over the workspace root when resolving.
2. Copying happens in `prepare`. Imports added afterwards require manually copying the corresponding files into the run directory; data files and configuration files are invisible to `import` and must also be copied manually, with their source stated in `plan.md`. The evaluator finds them via `Path(__file__).resolve().parent` (`evaluator.py` sits in the run directory), and the seed program reads them by relative path (the cwd at runtime is the run directory); do not use the candidate's own `__file__`.
3. Copied-in dependencies count toward the approval hash: changing one is equivalent to changing the program, and requires `validate` again and a fresh approval from the user.
4. Dependencies and the environment are confirmed by `validate`'s `dependencies` check: local modules must be in the run directory, and third-party packages must be importable in the **interpreter used for evolution**. A package installed in the development environment but missing from the evolution environment is the most common first-round failure; before writing code, confirm the two sides match, or switch to a standard-library implementation. Do not use relative imports in the seed program (`from . import x`): it is loaded as a single file, so intra-package relative imports do not work.

## If the algorithm is not a single file, give feedback before acting

OpenEvolve rewrites only one file per round, `initial_program.py`; `evaluator.py` and the other files in the run directory do not take part in mutation. First judge whether the current project satisfies this precondition:

- The mutable logic is concentrated in one function or class method, and the rest of the code merely calls it → satisfied; just mark that block.
- The hot path (the computation that actually determines solution quality) spans two or more files, or a single file is left with only a thin wrapper that "calls A, calls B" → not satisfied: mutation can only change the wrapper layer, and the metric will not move.

When it is not satisfied, do not merge silently, and do not just start the run and burn iterations on ineffective mutations. Explain the reason to the user first, for example:

> The current algorithm is split between `f()` in `a.py` and `g()` in `b.py`. OpenEvolve changes only one file per round, and there is no sufficiently large mutable block within a single file, so evolution can only change the call order and the metric will not improve.

Then use `ask_user_question` to offer the possible fixes:

1. **Merge**: copy the functions involved in evolution, together with their direct dependencies, into `initial_program.py`, keeping the imports of external libraries.
2. **Pin the dependencies**: leave the auxiliary modules in the run directory (`prepare` copies the imported files, copy the rest manually), and have `EVOLVE-BLOCK` enclose only the actual decision function. These files do not take part in mutation, but they count toward the approval hash, so any change requires `validate` again.
3. **Narrow the scope**: evolve only one stage and hard-code the rest.
4. **Not suitable**: when the hot path cannot be gathered into a single function, say plainly that this task is not suitable for single-file evolution; do not force a block just to get a run going.

Whichever option is chosen, make sure after the changes that `evaluator.py` still runs in the run directory: the import paths and data file paths must match the new file layout.

## Ask first when information is incomplete

The following four items should be settled before starting:

1. Which file to evolve (usually the path of an existing program in the workspace).
2. Which part may be modified (a function, a class method, or a module-level function).
3. How "better" is measured (the metric definition and direction, maximize or minimize).
4. The iteration budget, and whether comparison with existing results is needed.

When this information is missing, use DSH's `ask_user_question`: give options for each question, multi-select allowed; ask the 2–3 most critical questions at a time, and give a recommended default for each so the user can adopt it directly. Do not re-ask questions the user skipped; continue with the default value, and write the adopted values into `plan.md`.

Three items cannot be assumed: the metric definition, the modifiable scope, and the data source. A wrong judgment sends the whole run in the wrong direction.

When an assumption is truly necessary, write it into an "Assumptions" section at the top of `plan.md` and list it in your reply.

When the user gives only a task name and no code (for example, just "Packing 26 circles"), first confirm which code in the workspace to use, and who writes the seed program and the evaluator.

## Determine the modifiable scope first

The object of evolution is "a runnable program plus a marked section of code." First determine the part of the task that actually needs searching:

- Usually the body of one function, such as construction, a heuristic, a scheduling policy, or a hyperparameter computation.
- Marking the whole file is a common mistake: I/O, argument parsing, print statements, and `if __name__` get rewritten every round too, and unrelated edits dilute real improvements.
- The block should be as short as possible. `max_code_length` defaults to 10000 characters; keep the code inside the block to within a few hundred lines, because the whole segment is rewritten every round.
- `import` dependencies outside the block; do not introduce libraries inside the block that do not exist in the interpreter.

## Seed program

- **Runnable as-is**: execute it with the interpreter bound to the run, with no network access and no reading of nonexistent files. A seed program that cannot run produces no valid iterations at all.
- **Deterministic**: fix the random seed; do not depend on time, process ID, or the iteration order of a `set`.
- **Runnable with room to improve**: the initial score should be clearly below the expected optimum. A solution that is already globally optimal has no room to improve; a skeleton that cannot run makes every round's evaluation fall into the exception branch.
- Do not write the answer into the seed program: do not pre-load an optimal parameter table, and do not keep constants from a known optimal result.

## Evaluator

The entry point is fixed as `def evaluate(program_path) -> dict`, and the returned dict **must** contain `combined_score` (float, larger is better).

- **A missing `combined_score` degrades silently**: OpenEvolve logs only a warning, then falls back to other fields for the score, and selection quality drops with it. Any other fields may be added, but the main score can only use this name.
- **The score should be continuous and improvable**: a 0/1 binary metric, or one that only changes at the very end, turns evolution into random search. Feasibility should enter the score as a penalty term (feasible solutions score high, infeasible ones low) rather than being zeroed out, unless the solution truly has no value.
- **Invalid candidates must be handled**: evolution will certainly produce programs with syntax errors, failed imports, or runs that never terminate. Catch each with `try/except` and return the lowest score; otherwise OpenEvolve retries until timeout and then records 0, and retry time eats into the evaluation time available to valid candidates.
- **The seed program is evaluated from a temporary copy**: each round, OpenEvolve first writes the candidate to a system temp file and then hands it to `evaluate` (`openevolve/evaluator.py:286`), so `Path(program_path).parent` is a temp directory, not the run directory. Base dependencies and data on `Path(__file__).resolve().parent` (the directory containing `evaluator.py`) without exception; when a subprocess is needed, point `cwd` and `PYTHONPATH` at that directory, not at the candidate file's directory. The self-check also evaluates from a temporary copy, so getting this wrong fails directly.
- **Whether other files can be reached is up to the evaluator**: OpenEvolve puts only the directory containing `evaluator.py` on `sys.path` (`openevolve/evaluator.py:115-117`), while the candidate itself is in a temp file. When loading the candidate in-process, `import data_loader` hits the run directory; with a subprocess you must point `cwd` or `PYTHONPATH` at the run directory yourself. Do not use `__file__` in the seed program to find data (it points at the temp directory); use a path relative to the run directory or an absolute path.
- **Failures must be explained in the result**: return `{"combined_score": <lowest score>, "error": "reason it is infeasible"}`, or include `"feasible": false`. With only a lowest-score sentinel, neither the self-check nor the UI can distinguish "the candidate does not run" from "the candidate is genuinely bad," and the best result may be a program that never ran.
- **Leave headroom in the penalty magnitude**: an infeasible solution's score must be strictly below any feasible solution (when the feasible distance is 3300~4400, `-1e6` is low enough), and the reason for the penalty must go into `error`; do not score an infeasible solution as 0 or leave it inside the feasible range.
- **Evaluation should be fast**: the default timeout for a single evaluation is 60 seconds, shorter is better (the plugin's self-check warns once it exceeds half the timeout). Time-consuming operations such as training or solving should be done before evaluation, not repeated for every candidate.
- **Evaluation should be repeatable**: evaluating the same program twice in a row must give the same score; otherwise selection rests on random fluctuations.

### How to load the candidate

Loading the candidate in-process with `importlib` is recommended: the candidate's `import` then hits the run directory on `sys.path`, and relative paths hit the cwd (the run directory).

```python
import importlib.util
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent          # the directory containing evaluator.py, i.e. the run directory
sys.path.insert(0, str(HERE))                   # let the candidate import modules from the run directory

def load(program_path):
    spec = importlib.util.spec_from_file_location('candidate', program_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)             # the candidate's top-level code executes here
    return module
```

When starting a subprocess, set `cwd` to the run directory (`cwd=HERE`) and set `PYTHONPATH`; do not use `Path(program_path).parent`: the candidate is in a temp directory, and your dependencies are not there. The self-check's `smoke_eval` evaluates exactly from a temporary copy, so this mistake fails directly at the `validate` stage.

## Common failure modes

| Symptom | Cause |
|---|---|
| Every round reports "no valid candidate produced" | The block is too large or the program no longer runs after the edit; or `max_tokens` is too small and the output is truncated |
| The score does not change | The metric is binary, or the seed program is already near the ceiling |
| The first few rounds are fine, then failures continue | The evaluator does not handle invalid code, and retries exhaust the time |
| The score fluctuates noticeably | The evaluation has randomness or time dependence |
| The best result stays the same very low score | The evaluator looks for dependencies or data in the candidate's own directory, so it fails once the candidate moves to a temporary copy; or the seed program itself does not run |
| The score does not change after an edit | The edited code is not on the execution path (wrong block placement) |

## Steps after writing

Run `validate` immediately after `prepare`. The self-check covers syntax, EVOLVE-BLOCK, the evaluator contract, smoke evaluation, invalid-input handling, repeatability, score usability, configuration, and LLM connectivity; `fail` must be fixed, and for `warn` you should confirm the reason before deciding whether to accept it.

The self-check can cover only what is mechanically judgeable; whether the marked logic is worth evolving requires human judgment, and should be explained in `plan.md`.
