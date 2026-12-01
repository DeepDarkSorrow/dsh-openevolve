"""The only place that touches OpenEvolve internals.

The sidecar and the Host both speak the plugin's own file protocol
(``run.json`` / ``status.json`` / ``events.jsonl``). Everything that depends on
OpenEvolve's Python object graph is funnelled through the three functions
below, so a later change to OpenEvolve only has to be mirrored here.

Verified against OpenEvolve 0.3.x and 0.4.x (installed from PyPI / the official repo,
never patched):
  * ``OpenEvolve(initial_program_path, evaluation_file, config, output_dir)``
  * ``await controller.run(iterations=, target_score=, checkpoint_path=)``
  * ``controller.database.programs`` (dict id -> Program), ``.best_program_id``,
    ``.last_iteration``, ``.islands`` (list[set[id]]),
    ``.island_best_programs`` (list[id | None])
  * ``controller.parallel_controller.request_shutdown()``
  * ``Program`` fields used here: ``id``, ``parent_id``, ``generation``,
    ``iteration_found``, ``metrics``, ``changes_description``, ``metadata``
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional

#: OpenEvolve minor versions whose object graph this adapter was verified against.
SUPPORTED_MAJOR_MINOR = ("0.3", "0.4")


def is_supported(version: str) -> bool:
    """True when ``version`` looks like one of the verified minor versions."""
    parts = str(version or "").split(".")
    return len(parts) >= 2 and f"{parts[0]}.{parts[1]}" in SUPPORTED_MAJOR_MINOR


def openevolve_version() -> str:
    """Return the imported OpenEvolve version string (never raises)."""
    try:
        from openevolve._version import __version__  # type: ignore[attr-defined]

        return str(__version__)
    except Exception:  # pragma: no cover - version module is optional
        try:
            from importlib.metadata import version

            return version("openevolve")
        except Exception:
            return "unknown"


def apply_dotenv(path: str) -> int:
    """Load ``KEY=VALUE`` pairs from ``path`` into ``os.environ``.

    OpenEvolve 0.4.x resolves ``${VAR}`` straight from the process environment
    (0.3.x also looked for a ``.env`` by itself). The plugin therefore loads the
    workspace ``.env`` before touching any config, and never overrides a
    variable that is already set.

    Returns the number of variables applied.
    """
    applied = 0
    try:
        with open(path, "r", encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except OSError:
        return 0
    for line in lines:
        text = line.strip()
        if not text or text.startswith("#"):
            continue
        if text.lower().startswith("export "):
            text = text[7:].lstrip()
        if "=" not in text:
            continue
        key, _, raw = text.partition("=")
        key = key.strip()
        value = raw.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        if key and key not in os.environ:
            os.environ[key] = value
            applied += 1
    return applied


def dotenv_for_run(run_dir: str) -> Optional[str]:
    """Best-effort path of the ``.env`` that belongs to this run."""
    explicit = os.environ.get("OPENEVOLVE_DOTENV")
    if explicit and os.path.isfile(explicit):
        return explicit
    try:
        import json

        with open(os.path.join(run_dir, "run.json"), "r", encoding="utf-8") as handle:
            workspace = json.load(handle).get("workspace") or ""
    except Exception:
        workspace = ""
    candidate = os.path.join(workspace, ".env") if workspace else ""
    return candidate if candidate and os.path.isfile(candidate) else None


def construct_controller(run_dir: str, config: Any):
    """Build a controller for one run directory.

    ``output_dir`` is pinned to ``<run_dir>/openevolve_output`` so checkpoints,
    logs and ``best/`` never leak outside the run.
    """
    from openevolve.controller import OpenEvolve

    return OpenEvolve(
        initial_program_path=os.path.join(run_dir, "initial_program.py"),
        evaluation_file=os.path.join(run_dir, "evaluator.py"),
        config=config,
        output_dir=os.path.join(run_dir, "openevolve_output"),
    )


def combined_score(metrics: Optional[Dict[str, Any]]) -> Optional[float]:
    """Extract the ranking score OpenEvolve uses, tolerating missing metrics."""
    if not metrics:
        return None
    value = metrics.get("combined_score")
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    numeric = [v for v in metrics.values() if isinstance(v, (int, float)) and not isinstance(v, bool)]
    return float(sum(numeric) / len(numeric)) if numeric else None


def _island_of(program, database) -> Optional[int]:
    """Locate a program's island by membership; ``metadata['island']`` is a hint."""
    meta = getattr(program, "metadata", None) or {}
    hinted = meta.get("island")
    islands = getattr(database, "islands", None) or []
    if isinstance(hinted, int) and 0 <= hinted < len(islands):
        if program.id in islands[hinted]:
            return hinted
    for index, members in enumerate(islands):
        if program.id in members:
            return index
    return hinted if isinstance(hinted, int) else None


def snapshot(database) -> Dict[str, Any]:
    """Read the live database into plain data. Read-only, no locks, no reindexing.

    Called about once per second; cost is O(programs) with no LLM or evaluator
    work, so it does not slow the evolution loop down.
    """
    programs: List[Dict[str, Any]] = []
    island_counts: Dict[int, int] = {}
    island_best: Dict[int, float] = {}

    for program in list(getattr(database, "programs", {}).values()):
        metrics = dict(getattr(program, "metrics", None) or {})
        score = combined_score(metrics)
        island = _island_of(program, database)
        meta = getattr(program, "metadata", None) or {}
        programs.append(
            {
                "id": program.id,
                "parentId": getattr(program, "parent_id", None),
                "generation": int(getattr(program, "generation", 0) or 0),
                "iteration": int(getattr(program, "iteration_found", 0) or 0),
                "score": score,
                "metrics": metrics,
                "island": island,
                "changes": str(meta.get("changes") or getattr(program, "changes_description", "") or ""),
                "timestamp": float(getattr(program, "timestamp", 0.0) or 0.0),
                # Carry the code along too: the sidecar persists it, otherwise history nodes keep only the score once the run ends.
                "code": str(getattr(program, "code", "") or ""),
            }
        )
        if island is not None:
            island_counts[island] = island_counts.get(island, 0) + 1
            if score is not None:
                island_best[island] = max(island_best.get(island, score), score)

    best_id = getattr(database, "best_program_id", None)
    best = next((p for p in programs if p["id"] == best_id), None)
    if best is None and programs:
        scored = [p for p in programs if p["score"] is not None]
        best = max(scored, key=lambda p: p["score"]) if scored else None

    return {
        "iteration": int(getattr(database, "last_iteration", 0) or 0),
        "programs": programs,
        "evaluated": len(programs),
        "best": best,
        "islands": [
            {
                "id": index,
                "programs": island_counts.get(index, 0),
                "bestScore": island_best.get(index),
            }
            for index in range(len(getattr(database, "islands", None) or []))
        ],
    }


def request_stop(controller) -> bool:
    """Ask a running controller to shut down after the current iteration."""
    parallel = getattr(controller, "parallel_controller", None)
    if parallel is None:
        return False
    try:
        parallel.request_shutdown()
        return True
    except Exception:
        return False
