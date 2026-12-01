# dsh-openevolve Run Report

Use these rules when the user says "evolution is done," "the run finished," "summarize it for me," or "write a report." Facts in the report come only from `openevolve({ action: "report" })`; do not fill in numbers from conversational memory or guesswork.

## Step 1: Gather the material

1. `openevolve({ action: "report", runId })` — when `runId` is omitted, the most recent run is used; when it is not in the current workspace, give it explicitly.
2. When you need the full text of the best program, read `openevolve_output/best/best_program.py`; when you need the change details, read `diff.lines`.
3. Copy scores, iteration counts, and short programId verbatim from the report; do not round them into nicer-looking numbers.

## Report structure

### 1. Problem background

What is being solved, how the metric is defined (larger-is-better or smaller-is-better, and what `combined_score` means physically), what constraints exist, where the seed program came from, and what the initial score is. The user cares about "what this number means," not a restatement of the task name.

### 2. Evolution approach

Which code is being mutated (the range `EVOLVE-BLOCK` covers), how the evaluator scores, why this structure suits evolution, and the budget (iterations and time). If the seed program was obtained by lightly modifying the user's code, state in one sentence what was changed.

### 3. Explored approaches

**Do not list iteration by iteration.** 200 iterations would mean 200 entries, which the reader cannot get through; `report` has already compressed 600 attempts into four groups of material. Pick 3–6 worthwhile ones to write about:

- **Breakthroughs** (`records`): which iteration, what changed, from what to what (`delta`), and what it hangs under (`parentChanges`). Write the large jumps first; when `records` is truncated, state the total count from `stats.recordBreaks` — do not pretend only these few exist.
  When judging the value of an improvement, look at its parent first: the same change hanging under an already-better parent solution means something entirely different from the same change under an early solution.
- **Systematic lines of attack** (`directions`): group directions that recur with the same wording into one, and write how many times each was tried, the best score it reached (`bestScore`), and whether `brokeRecord` is true. For a line tried many times without a breakthrough, state clearly where it stalled — "tried many times, this path does not work" carries more information than a single failure.
- **Novel but ineffective** (`failures`): pick only approaches clearly different from the two groups above, state precisely what the hypothesis was (as seen from `changes`), and the mechanism of failure: the `error` text, `feasible=false`, or a score that collapses to the sentinel. Do not just write "it failed"; write "why this hypothesis does not hold."
- **Plateaus** (`plateaus`): intervals of consecutive iterations with no new record; write the start and end iterations and the score at the time, in one sentence.

**Improvements that did not make it into the final code must be explained separately.** Entries in `records` with `onBestPath=false` are branches that genuinely raised the score but are not on this final ancestor chain:

- State what it was attached after (`parentId` / `parentChanges`), and how much it raised the score, from what to what;
- Use `descendants` and `stats.bestScore` to explain why it did not survive: zero descendants means this branch stopped on its own; descendants that continue but whose best score is still below the final best means it was overtaken by another branch with the same parent; if its traces genuinely cannot be found in the final code, say plainly "this improvement did not make it into the final code."
- Do not merge these improvements into "Best approach"; their value is in showing which directions the search tried and why they were not adopted.

Use `trace` only to illustrate the overall trend (from which iteration it barely moves, which iterations failed consecutively); do not paste 200 lines into the report. Explain skipped iterations (`skipped`) separately with their reason.

### 4. Best approach

Start with `lineage`: every link from the seed program to the final best (which iteration, what it was attached to, what changed, what the score was) — these are "the changes that survived into the final code." Then use `diff` to explain what actually changed relative to the seed program and why it works. Do not put improvements outside the ancestor chain in this section; put them in the previous section's "improvements that did not make it into the final code." A non-empty `best.failed` or `best.error` means the evaluation did not pass; do not treat it as an improvement, and state the failure reason directly.

### 5. Final result

Initial score → final score, the size of the improvement, whether `targetScore` was reached, elapsed time and the actual number of evaluations, and the artifact path (`openevolve_output/best/best_program.py`). Give an actionable conclusion: whether this program can be dropped straight back into the user's project, and what still needs changing.

## Rules

- Write in the user's language; 400–800 characters, one small table for per-iteration scores at most, the rest in short paragraphs.
- Do not write evaluations without numeric support such as "significant effect" or "substantial improvement"; state exactly how much it improved.
- If the run is not finished (`status` is still `running` / `stopped`) or there are no valid scores, say so at the very start, then write from the completed part.
- Close with a "Limitations" paragraph: what the evaluator only covers, which directions were not tried, and the budget constraints.
