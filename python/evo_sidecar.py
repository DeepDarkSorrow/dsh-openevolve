#!/usr/bin/env python3
"""OpenEvolve sidecar for the DSH evolution plugin.

Usage::

    <run.json:environment.pythonPath> evo_sidecar.py <run_dir>

The sidecar owns exactly one evolution run. It starts an OpenEvolve controller
in this process, polls the live program database once per second, and turns
that into two files the Host can read cheaply:

* ``<run_dir>/.dsh/status.json`` — replaced atomically, always a whole document
* ``<run_dir>/.dsh/events.jsonl`` — appended, one JSON object per line

Everything the sidecar knows about OpenEvolve goes through ``adapters.py``.
It never writes ``run.json`` (the Host owns that file) and never prints the
API key.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import signal
import sys
import time
import traceback
from pathlib import Path
from typing import Any, Dict, Optional, Set

sys.path.insert(0, str(Path(__file__).resolve().parent))

import adapters  # noqa: E402  (sibling module, path fixed above)
import llm_probe  # noqa: E402  (sibling module, path fixed above)

POLL_INTERVAL = 1.0
_SKIP_PATTERN = re.compile(r"Iteration (\d+) error(?: \[[^\]]*\])?: (.+)$")
HEARTBEAT_STALE_AFTER = 15.0

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_STOPPED = 3

#: Log lines that mean the endpoint rejected the key. OpenEvolve retries each
#: round four times, so spotting this lets us stop the run instead of letting it
#: march through the remaining rounds with the same 401.
_AUTH_FAILURE = re.compile(
    r"(?:HTTP|Error code:)\s*40[13]|Authentication Fails|invalid[_ ]api[_ ]key"
    r"|Incorrect API key|api key[^\n]{0,40}invalid",
    re.IGNORECASE,
)


class ModelAuthError(RuntimeError):
    """The LLM endpoint rejected the configured key; no round can succeed."""


def now() -> float:
    return time.time()


def read_json(path: Path, default: Any = None) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def write_json_atomic(path: Path, payload: Any) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


class EventLog:
    """Append-only JSONL writer that resumes the sequence after a restart."""

    def __init__(self, path: Path, run_id: str) -> None:
        self.path = path
        self.run_id = run_id
        self.seq = self._last_seq()

    def _last_seq(self) -> int:
        try:
            with self.path.open("rb") as handle:
                handle.seek(0, os.SEEK_END)
                size = handle.tell()
                handle.seek(max(0, size - 8192))
                tail = handle.read().decode("utf-8", "replace").strip().splitlines()
        except FileNotFoundError:
            return 0
        for line in reversed(tail):
            try:
                return int(json.loads(line).get("seq") or 0)
            except Exception:
                continue
        return 0

    def emit(self, event_type: str, **fields: Any) -> None:
        self.seq += 1
        record = {"seq": self.seq, "ts": now(), "type": event_type, "runId": self.run_id}
        record.update({k: v for k, v in fields.items() if v is not None})
        with self.path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")


class Sidecar:
    def __init__(self, run_dir: Path, resume_from: Optional[str] = None) -> None:
        self.run_dir = run_dir
        self.resume_from = resume_from
        self._resumed_iteration = self.checkpoint_iteration(Path(resume_from)) if resume_from else 0
        self.dsh_dir = run_dir / ".dsh"
        self.dsh_dir.mkdir(parents=True, exist_ok=True)
        self.run_meta = read_json(run_dir / "run.json", {}) or {}
        self.run_id = str(self.run_meta.get("runId") or run_dir.name)
        self.max_iterations = int((self.run_meta.get("budget") or {}).get("maxIterations") or 0)
        self.target_score = (self.run_meta.get("goal") or {}).get("targetScore")
        # Best score in the records before resuming: when the target score was already reached
        # in the previous segment this resume must ignore the target, otherwise OpenEvolve judges
        # "target reached" as soon as it enters the loop and stops once more, burning an iteration.
        # Must be declared before _seed_from_records(), or that assignment overwrites it with None.
        self.resumed_best: Optional[float] = None
        self.events = EventLog(self.dsh_dir / "events.jsonl", self.run_id)
        self.started_at = now()
        self.status = "running"
        self.stop_reason: Optional[str] = None
        self.error: Optional[Dict[str, str]] = None
        self.exit_code = EXIT_OK
        self.seen: Set[str] = set()
        self.best_id: Optional[str] = None
        # On resume the "best" in the database is inherited; the first snapshot must not be recorded as a new best of this segment.
        self._sync_best_on_first_snapshot = bool(resume_from)
        self._replayed_iterations: set[int] = set()
        self.new_best_count = 0
        self.evaluated_total = 0
        self.programs: Dict[str, Dict[str, Any]] = {}
        self.programs_log = self.dsh_dir / "programs.jsonl"
        self.logs_dir = run_dir / "openevolve_output" / "logs"
        # A checkpoint only holds what the database had when it was written. If iteration 5 then
        # finished and only afterwards the process was stopped, iteration 5 exists only in
        # programs.jsonl and not in the checkpoint; resuming from the checkpoint produces iteration 5
        # again and the history shows two sets of the same iteration. Move these results that sit
        # "outside the checkpoint" into previous attempts first, so after the resume each iteration
        # has exactly one record.
        self._prune_beyond_checkpoint()
        # On resume the database hands back all existing programs at once. Load the ids already
        # recorded in programs.jsonl into seen first, otherwise the sidecar rewrites every old
        # program and re-emits every event, doubling both the iteration count and the "new best"
        # count out of thin air.
        self._seed_from_records()
        # This directory may already hold the logs of a previous attempt. Treat the existing
        # content as history and only follow the file from its tail; otherwise a retry treats an
        # old `Iteration N error: ... 401` as a new error of this run: it not only emits a bogus
        # round_skipped, it also triggers the auth abort, killing a freshly started run whose key is
        # actually fine within a second and replaying the previous key's 401 message in the UI.
        self._log_offsets: Dict[str, int] = {}
        try:
            for path in self.logs_dir.glob("*.log"):
                if path.is_file():
                    self._log_offsets[str(path)] = path.stat().st_size
        except OSError:
            pass
        # Checkpoints are also "history already lying in the directory". The checkpoint used to
        # resume already exists, so without recording it at startup the event stream immediately
        # emits a fake "checkpoint saved".
        self._seen_checkpoints: Set[str] = set()
        try:
            for path in (run_dir / "openevolve_output" / "checkpoints").glob("checkpoint_*"):
                if path.is_dir():
                    self._seen_checkpoints.add(str(path))
        except OSError:
            pass
        self.skipped: list = []
        self._skipped: Set[int] = set()
        self.auth_error: Optional[str] = None
        self.parent_pid = os.getppid()
        self.controller = None
        self._log_tail: list[str] = []

    # -- resume ---------------------------------------------------------
    @staticmethod
    def checkpoint_iteration(checkpoint_path: Path) -> int:
        """Iteration a checkpoint directory stands for.

        The directory name is *not* authoritative: at the end of a run
        OpenEvolve saves a final checkpoint named after the iteration limit
        (``checkpoint_10`` when the budget is 10) even though the database only
        got to iteration 6. Treating that name as progress makes a resume look
        like "0 rounds left" and refuses to start. So the programs inside the
        checkpoint win; ``best_program_info.iteration`` is next (its
        ``current_iteration`` is that same misleading limit), and the name is
        only a fallback for a checkpoint without any program yet.
        """
        iterations = []
        programs_dir = checkpoint_path / "programs"
        try:
            for path in programs_dir.glob("*.json"):
                record = read_json(path, {}) or {}
                # The database writes iteration_found; only old records may carry iteration.
                for key in ("iteration_found", "iteration"):
                    value = record.get(key)
                    if isinstance(value, int):
                        iterations.append(value)
                        break
        except OSError:
            pass
        if iterations:
            return max(iterations)
        info = read_json(checkpoint_path / "best_program_info.json", {}) or {}
        for key in ("iteration", "current_iteration"):
            value = info.get(key)
            if isinstance(value, int):
                return value
        match = re.search(r"checkpoint_(\d+)", checkpoint_path.name)
        if match:
            return int(match.group(1))
        return 0

    @staticmethod
    def reconcile_checkpoint_metadata(checkpoint_path: Path) -> Optional[dict]:
        """Make ``metadata.json`` agree with the programs the checkpoint holds.

        OpenEvolve writes ``last_iteration`` from the iteration that *triggered*
        the checkpoint, while the database snapshot itself can already contain
        later iterations: with parallel evolution iteration 5 may finish before
        iteration 4, so ``checkpoint_4`` carries iteration-5 programs but says
        ``last_iteration=4``. Resuming then starts again at 5 and the run grows a
        second set of iteration-5 records. The final checkpoint has the opposite
        skew (named after the budget, e.g. ``checkpoint_10`` when only 6 rounds
        ran), so trust the programs and only trust them.

        Returns ``{"from": old, "to": new}`` when the file was rewritten, else
        ``None``. The original is kept once as ``metadata.json.resume-backup``.
        """
        metadata_path = checkpoint_path / "metadata.json"
        metadata = read_json(metadata_path, None)
        if not isinstance(metadata, dict):
            return None
        progress = Sidecar.checkpoint_iteration(checkpoint_path)
        if progress <= 0:
            return None
        previous = metadata.get("last_iteration")
        if previous == progress:
            return None
        backup = checkpoint_path / "metadata.json.resume-backup"
        if not backup.exists():
            try:
                shutil.copy2(metadata_path, backup)
            except OSError:
                pass
        metadata["last_iteration"] = progress
        try:
            metadata_path.write_text(json.dumps(metadata), encoding="utf-8")
        except OSError:
            return None
        return {"from": previous, "to": progress}

    def _prune_beyond_checkpoint(self) -> None:
        """Move records the resumed checkpoint cannot reproduce into previous attempts.

        A checkpoint holds what the database had when it was written. If the run
        kept going afterwards — iteration 5 completed, then the process was
        stopped before the next checkpoint — those later rounds exist only in
        ``programs.jsonl``. Resuming from the checkpoint re-runs that iteration,
        so without this the history would show two iteration-5 sets while the
        database only knows the new one. The orphaned rounds are not lost: they
        land in ``.dsh/attempts/<stamp>-orphaned-rounds/`` and an event says so.
        """
        if not self.resume_from:
            return
        try:
            lines = self.programs_log.read_text(encoding="utf-8").splitlines()
        except OSError:
            return
        limit = self._resumed_iteration
        keep: list[str] = []
        orphans: list[str] = []
        rounds: Set[int] = set()
        for line in lines:
            try:
                record = json.loads(line)
            except Exception:
                keep.append(line)
                continue
            iteration = record.get("iteration")
            if isinstance(iteration, int) and iteration > limit:
                orphans.append(line)
                rounds.add(iteration)
            else:
                keep.append(line)
        if not orphans:
            return
        stamp = time.strftime("%Y%m%d-%H%M%S")
        dest = self.dsh_dir / "attempts" / f"{stamp}-orphaned-rounds"
        try:
            dest.mkdir(parents=True, exist_ok=True)
            (dest / "programs.jsonl").write_text("\n".join(orphans) + "\n", encoding="utf-8")
            (dest / "attempt.json").write_text(json.dumps({
                "archivedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                "kind": "orphaned-rounds",
                "reason": "iterations pruned by the resume because they are not in the checkpoint",
                "checkpoint": {"iteration": limit},
                "run": {"maxIterations": self.max_iterations},
            }, ensure_ascii=False), encoding="utf-8")
            self.programs_log.write_text(("\n".join(keep) + "\n") if keep else "", encoding="utf-8")
        except OSError as exc:
            print(f"[sidecar] prune beyond checkpoint failed: {exc}", file=sys.stderr, flush=True)
            return
        archived = str(dest.relative_to(self.run_dir))
        self.events.emit(
            "resume_pruned",
            checkpointIteration=limit,
            programs=len(orphans),
            iterations=sorted(rounds),
            archived=archived,
        )
        print(
            f"[sidecar] resume from iteration {limit}: moved {len(orphans)} record(s) of "
            f"iteration(s) {sorted(rounds)} (not in the checkpoint) to {archived}",
            file=sys.stderr,
            flush=True,
        )

    def _seed_from_records(self) -> None:
        try:
            lines = self.programs_log.read_text(encoding="utf-8").splitlines()
        except OSError:
            return
        best_score: Optional[float] = None
        for line in lines:
            try:
                record = json.loads(line)
            except Exception:
                continue
            program_id = str(record.get("id") or "")
            if not program_id:
                continue
            self.seen.add(program_id)
            self.programs[program_id] = {
                "id": program_id,
                "parentId": record.get("parentId"),
                "score": record.get("score"),
            }
            score = record.get("score")
            if isinstance(score, (int, float)) and (best_score is None or score > best_score):
                best_score = float(score)
                self.best_id = program_id
        self.evaluated_total = len(self.seen)
        self.resumed_best = best_score

    # -- status ---------------------------------------------------------
    def _snapshot_status(self) -> Dict[str, Any]:
        elapsed = max(1.0, now() - self.started_at)
        database_snapshot = adapters.snapshot(self.controller.database) if self.controller else None
        if database_snapshot:
            self._ingest(database_snapshot)
            iteration = database_snapshot["iteration"]
            islands = database_snapshot["islands"]
            best = database_snapshot["best"]
        else:
            iteration, islands, best = 0, [], None

        rate = self.evaluated_total / elapsed * 60.0
        remaining = max(0, self.max_iterations - iteration) if self.max_iterations else None
        eta = (remaining / (rate / 60.0)) if (rate > 0 and remaining is not None) else None
        return {
            "schemaVersion": 1,
            "runId": self.run_id,
            "status": self.status,
            "pid": os.getpid(),
            "startedAt": self.started_at,
            "updatedAt": now(),
            "iteration": iteration,
            "maxIterations": self.max_iterations or None,
            "best": None
            if best is None
            else {
                "programId": best["id"],
                "score": best.get("score"),
                "metrics": best.get("metrics") or {},
                "iterationFound": best.get("iteration"),
                "generation": best.get("generation"),
                "island": best.get("island"),
                "changes": best.get("changes") or None,
            },
            "progress": {
                "evaluated": self.evaluated_total,
                "failed": max(0, iteration - max(0, self.evaluated_total - 1)),
                "newBest": self.new_best_count,
                "ratePerMin": round(rate, 2),
                "elapsedSec": round(elapsed, 1),
                "etaSec": None if eta is None else round(eta, 0),
            },
            "islands": islands,
            "skipped": self.skipped[-20:],
            "lastEventSeq": self.events.seq,
            "resumedFrom": None
            if not self.resume_from
            else {"iteration": self._resumed_iteration, "path": self.resume_from},
            "stopReason": self.stop_reason,
            "exitCode": None if self.status == "running" else self.exit_code,
            "error": self.error,
        }

    def _ingest(self, database_snapshot: Dict[str, Any]) -> None:
        """Turn newly seen programs into per-program events."""
        for program in database_snapshot["programs"]:
            program_id = program["id"]
            self.programs[program_id] = program
            if program_id in self.seen:
                continue
            self.seen.add(program_id)
            self.evaluated_total += 1
            self._record_program(program)
            parent = self.programs.get(program.get("parentId") or "")
            parent_score = parent.get("score") if parent else None
            delta = None
            if program.get("score") is not None and parent_score is not None:
                delta = round(float(program["score"]) - float(parent_score), 6)
            is_best = program_id == (database_snapshot["best"] or {}).get("id")
            self.events.emit(
                "program_evaluated",
                iteration=program.get("iteration"),
                programId=program_id,
                parentId=program.get("parentId"),
                score=program.get("score"),
                delta=delta,
                metrics=program.get("metrics") or None,
                island=program.get("island"),
                generation=program.get("generation"),
                changes=(program.get("changes") or None),
                isNewBest=is_best,
            )
        current_best = (database_snapshot["best"] or {}).get("id")
        if self._sync_best_on_first_snapshot:
            self._sync_best_on_first_snapshot = False
            if current_best:
                self.best_id = current_best
            return
        if current_best and current_best != self.best_id:
            self._mark_best(database_snapshot["best"], database_snapshot)

    def _scan_run_log(self) -> None:
        """Surface rounds OpenEvolve gave up on, with its own reason text.

        A round that produces nothing leaves no trace in the database, so the UI
        could only say "no valid candidate". OpenEvolve logs the actual reason
        ("Iteration 1 error: No valid code found in response"), so we tail the log
        and turn those lines into events — no source change inside OpenEvolve.
        """
        try:
            files = sorted(
                (path for path in self.logs_dir.glob("*.log") if path.is_file()),
                key=lambda path: path.stat().st_mtime,
            )
        except OSError:
            return
        for path in files:
            key = str(path)
            offset = self._log_offsets.get(key, 0)
            try:
                with path.open("r", encoding="utf-8", errors="replace") as handle:
                    handle.seek(offset)
                    chunk = handle.read()
                    self._log_offsets[key] = handle.tell()
            except OSError:
                continue
            for line in chunk.splitlines():
                match = _SKIP_PATTERN.search(line)
                if not match:
                    continue
                iteration = int(match.group(1))
                if iteration in self._skipped:
                    continue
                self._skipped.add(iteration)
                reason = match.group(2).strip()[:400]
                self.skipped.append({"iteration": iteration, "reason": reason})
                self.events.emit("round_skipped", iteration=iteration, reason=reason)
                if self.auth_error is None and _AUTH_FAILURE.search(reason):
                    self.auth_error = reason
                    print(f"[sidecar] auth rejected mid-run, stopping: {reason}", file=sys.stderr, flush=True)
                    if self.controller is not None:
                        adapters.request_stop(self.controller)

    def _scan_checkpoints(self) -> None:
        """Announce checkpoints as they hit disk.

        OpenEvolve only writes the directory in the checkpoint callback and logs nothing (the log
        has a single "Saved checkpoint" line whose format is unstable), so this follows the
        directory itself: a new `checkpoint_<n>` directory that already has files emits one event
        carrying iteration, relative path and size, so the user can see directly that "iteration 4
        saved a backup that can be resumed from".
        """
        root = self.run_dir / "openevolve_output" / "checkpoints"
        try:
            dirs = sorted(root.glob("checkpoint_*"))
        except OSError:
            return
        for path in dirs:
            if not path.is_dir():
                continue
            key = str(path)
            if key in self._seen_checkpoints:
                continue
            try:
                files = [item for item in path.rglob("*") if item.is_file()]
                # Skip a directory that was just mkdir'ed before the database was written; the next POLL_INTERVAL picks it up.
                if not files:
                    continue
                total = sum(item.stat().st_size for item in files)
            except OSError:
                continue
            self._seen_checkpoints.add(key)
            try:
                relative = str(path.relative_to(self.run_dir))
            except ValueError:
                relative = str(path)
            self.events.emit(
                "checkpoint_saved",
                iteration=self.checkpoint_iteration(path),
                path=relative,
                bytes=total,
                files=len(files),
            )

    def _record_program(self, program: Dict[str, Any]) -> None:
        """Append one full program record (code included) for the history view.

        The database lives only in the controller's memory, so without this the
        per-node code is gone the moment the run ends.
        """
        # With concurrency iterations may finish out of order; the checkpoint metadata is already
        # corrected to the highest iteration in the database, so a resume normally does not re-run
        # old iterations. If it does happen, leave a log line instead of silently growing a second
        # tree.
        iteration = program.get("iteration")
        if (
            self.resume_from
            and isinstance(iteration, int)
            and iteration <= self._resumed_iteration
            and iteration not in self._replayed_iterations
        ):
            self._replayed_iterations.add(iteration)
            print(
                f"[sidecar] replayed iteration {iteration} after resume from "
                f"{self._resumed_iteration}: checkpoint database disagreed with its metadata",
                file=sys.stderr,
                flush=True,
            )
        record = {
            "id": program.get("id"),
            "parentId": program.get("parentId"),
            "iteration": program.get("iteration"),
            "generation": program.get("generation"),
            "island": program.get("island"),
            "score": program.get("score"),
            "metrics": program.get("metrics") or None,
            "changes": program.get("changes") or None,
            "timestamp": program.get("timestamp"),
            "code": program.get("code") or "",
        }
        try:
            with self.programs_log.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
                handle.flush()
        except Exception as exc:  # telemetry must never break the run
            print(f"[sidecar] program record failed: {exc}", file=sys.stderr, flush=True)

    def _mark_best(self, program: Dict[str, Any], database_snapshot: Dict[str, Any]) -> None:
        self.best_id = program["id"]
        self.new_best_count += 1
        self.events.emit(
            "new_best",
            iteration=program.get("iteration") or database_snapshot.get("iteration"),
            programId=program["id"],
            score=program.get("score"),
            metrics=program.get("metrics") or None,
        )

    def write_status(self) -> None:
        try:
            write_json_atomic(self.dsh_dir / "status.json", self._snapshot_status())
        except Exception as exc:  # never let telemetry kill the run
            print(f"[sidecar] status write failed: {exc}", file=sys.stderr, flush=True)

    # -- lifecycle ------------------------------------------------------
    def _install_signals(self) -> None:
        """Claim SIGTERM.

        ``controller.run()`` installs its own SIGTERM handler and overwrites ours,
        so this runs again from the poll loop once the controller is live.
        """
        try:
            signal.signal(signal.SIGTERM, self._on_sigterm)
        except ValueError:  # not the main thread
            pass

    async def _poll_loop(self) -> None:
        first_tick = True
        while True:
            await asyncio.sleep(POLL_INTERVAL)
            if first_tick:
                first_tick = False
                self._install_signals()
            self._scan_run_log()
            self._scan_checkpoints()
            if os.getppid() != self.parent_pid:
                # The Host that started us is gone: stop instead of orphaning.
                print("[sidecar] host process changed, requesting shutdown", file=sys.stderr, flush=True)
                self.stop_reason = self.stop_reason or "host_gone"
                if self.controller is not None:
                    adapters.request_stop(self.controller)
                return
            self.write_status()

    async def run(self) -> int:
        from openevolve.config import load_config

        self._install_signals()
        self.events.emit("run_started", maxIterations=self.max_iterations or None, pid=os.getpid())
        self.write_status()

        dotenv = adapters.dotenv_for_run(str(self.run_dir))
        if dotenv:
            adapters.apply_dotenv(dotenv)

        poller = asyncio.create_task(self._poll_loop())
        result = None
        # A resume only fills the remaining budget: with a budget of 5 and a checkpoint stopped at
        # iteration 4 it runs 1 more iteration, not the "5 more iterations" of OpenEvolve's default
        # semantics (which would make the total 9).
        iterations = self.max_iterations or None
        if self.resume_from and self.max_iterations:
            iterations = max(1, self.max_iterations - self._resumed_iteration)
        try:
            # load_config also sits inside the try: a missing/invalid config is likewise "this run
            # failed", and it must not crash while leaving status=running behind.
            config = load_config(str(self.run_dir / "config.yaml"))
            self._preflight_llm(config)
            if self.resume_from:
                # Under concurrency the programs in a checkpoint can be ahead of the iteration
                # recorded in metadata; align last_iteration first so the resume does not regenerate
                # iterations that already ran.
                reconciled = self.reconcile_checkpoint_metadata(Path(self.resume_from))
                if reconciled:
                    print(
                        f"[sidecar] checkpoint metadata last_iteration "
                        f"{reconciled['from']} -> {reconciled['to']} (programs inside win)",
                        file=sys.stderr,
                        flush=True,
                    )
            self.controller = adapters.construct_controller(str(self.run_dir), config)
            # The target score is a "stop once reached" switch. When the previous segment already
            # passed it, keeping it only stops once more immediately, so a resume steps aside from
            # it and says so in the event.
            target_score = self.target_score
            target_ignored = False
            if (
                self.resume_from
                and target_score is not None
                and self.resumed_best is not None
                and self.resumed_best >= float(target_score)
            ):
                target_ignored = True
                target_score = None
                print(
                    f"[sidecar] target {self.target_score} already reached "
                    f"(best {self.resumed_best}); continuing without it",
                    file=sys.stderr,
                    flush=True,
                )
            if self.resume_from:
                self.events.emit(
                    "run_resumed",
                    iteration=self._resumed_iteration,
                    remainingIterations=iterations,
                    checkpoint=self.resume_from,
                    targetIgnored=target_ignored or None,
                )
            result = await self.controller.run(
                iterations=iterations,
                target_score=target_score,
                checkpoint_path=self.resume_from,
            )
            if self.auth_error:
                raise ModelAuthError(f"Model call rejected; aborted: {self.auth_error}")
            self.status, self.stop_reason = self._classify(result)
        except asyncio.CancelledError:
            self.status, self.stop_reason = "stopped", "cancelled"
            self.exit_code = EXIT_STOPPED
            raise
        except Exception as exc:  # noqa: BLE001 - report, never crash silently
            self.status = "failed"
            if isinstance(exc, ModelAuthError):
                self.stop_reason = "auth_error"
                self.error = {"message": str(exc), "traceback": ""}
            else:
                self.stop_reason = self.stop_reason or "error"
                self.error = {
                    "message": f"{type(exc).__name__}: {exc}",
                    "traceback": traceback.format_exc()[-4000:],
                }
            self.exit_code = EXIT_FAILED
            self.events.emit("error", message=self.error["message"], stopReason=self.stop_reason)
        finally:
            poller.cancel()
            try:
                await poller
            except (asyncio.CancelledError, Exception):
                pass
            if self.controller is not None:
                try:
                    self.write_status()
                except Exception:
                    pass
            self.events.emit(
                "run_finished",
                status=self.status,
                stopReason=self.stop_reason,
                exitCode=self.exit_code,
                iteration=self.controller.database.last_iteration if self.controller else None,
            )
            final = self._snapshot_status()
            final["status"] = self.status
            final["exitCode"] = self.exit_code
            write_json_atomic(self.dsh_dir / "status.json", final)
        return self.exit_code

    def _preflight_llm(self, config: Any) -> None:
        """Reject a key the endpoint refuses before any round is spent.

        The self-check runs the same probe, but a run can be approved with a
        validation report that was produced earlier (or a key that expired in
        between), so the sidecar does not trust it.
        """
        llm_conf = getattr(config, "llm", None)
        models = list(getattr(llm_conf, "models", []) or [])
        model = getattr(models[0], "name", "") if models else ""
        key = str(getattr(llm_conf, "api_key", "") or "")
        base = str(getattr(llm_conf, "api_base", "") or "")
        probe = llm_probe.probe(base, key, model)
        print(f"[sidecar] llm probe: {probe['level']} {probe['detail']}", file=sys.stderr, flush=True)
        if probe["level"] == "fail":
            raise ModelAuthError(f"Model call pre-check failed: {probe['detail']}")

    def _classify(self, result: Any) -> tuple[str, str]:
        """Name how the run ended.

        A stop request is the only thing that makes a run ``stopped``: OpenEvolve
        sets its own shutdown event while tearing the pool down after a normal
        finish, so that flag says nothing once ``run()`` has returned.
        """
        if self.stop_reason is not None:
            self.exit_code = EXIT_STOPPED
            return "stopped", self.stop_reason
        score = adapters.combined_score(getattr(result, "metrics", None)) if result else None
        if self.target_score is not None and score is not None and float(score) >= float(self.target_score):
            return "completed", "target_score"
        return "completed", "max_iterations"

    def _on_sigterm(self, _signum, _frame) -> None:
        """Host asked us to stop: shut the controller down instead of dying mid-write."""
        self.stop_reason = self.stop_reason or "user"
        if self.controller is not None:
            adapters.request_stop(self.controller)


def parse_args(argv: list[str]) -> tuple[Path, Optional[Path]]:
    """``evo_sidecar.py <run_dir> [--resume <checkpoint_dir>]``."""
    args = list(argv[1:])
    resume: Optional[Path] = None
    if "--resume" in args:
        index = args.index("--resume")
        if index + 1 >= len(args):
            raise ValueError("--resume requires a checkpoint directory")
        resume = Path(args[index + 1]).expanduser().resolve()
        del args[index:index + 2]
    if len(args) != 1:
        raise ValueError("usage: evo_sidecar.py <run_dir> [--resume <checkpoint_dir>]")
    return Path(args[0]).resolve(), resume


def main(argv: list[str]) -> int:
    try:
        run_dir, resume = parse_args(argv)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return EXIT_FAILED
    if not (run_dir / "run.json").is_file():
        print(f"[sidecar] missing run.json in {run_dir}", file=sys.stderr)
        return EXIT_FAILED
    if resume is not None:
        # Only accept this run's own checkpoint: another directory may belong to a different
        # attempt, and resuming from it would desync the database from programs.jsonl.
        allowed = (run_dir / "openevolve_output" / "checkpoints").resolve()
        if not str(resume).startswith(str(allowed) + os.sep) or not resume.is_dir():
            print(f"[sidecar] refusing to resume: {resume} is not a valid checkpoint under {allowed}", file=sys.stderr)
            return EXIT_FAILED

    sidecar = Sidecar(run_dir, str(resume) if resume else None)
    try:
        return asyncio.run(sidecar.run())
    except KeyboardInterrupt:
        return EXIT_STOPPED


if __name__ == "__main__":
    sys.exit(main(sys.argv))
