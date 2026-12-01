"""Pre-flight checks for one prepared run directory.

Invoked as ``selfcheck.py <run_dir>`` by the run's interpreter (the same one the
sidecar will use). Prints one JSON object: ``{"ok": bool, "checks": [...]}``.

Every check carries a ``level``: ``ok`` / ``warn`` / ``fail``. Only ``fail``
blocks the run; ``warn`` means "it will run, but you are likely to lose rounds
or the ability to resume". Checks are independent: a failure records why and
the probe continues.

Deliberately kept to twelve cheap checks — anything that cannot be verified
without spending an LLM call or a full evaluation belongs in the run, not here.
Two of them cost one extra evaluation each (bad input, repeat) and are skipped
when the seed already evaluates slowly; the rest are free. ``dependencies``
scans imports statically and asks the evolution interpreter whether each package
is importable, so a module that exists only in the development environment shows
up before the first round. The one network call is ``llm_probe.probe``: an authenticated
``GET /models`` (no tokens), falling back to a one-token chat completion only
when the endpoint has no such route. That is what catches a wrong/expired key
before a run starts.
"""

from __future__ import annotations

import contextlib
import importlib.util
import json
import math
import os
import re
import shutil
import signal
import sys
import tempfile
import time
import traceback
from typing import Any

SMOKE_TIMEOUT_SECONDS = 180
FAST_SEED_SECONDS = 15      # above this, skip extra evaluation probes so the self-check does not cost more than evolution
SLOW_SEED_SECONDS = 60      # above this, do not re-evaluate the seed program
PROBE_HANG_SECONDS = 5

# Common "failure sentinel scores" in evaluators: very low scores reserved for invalid
# candidates. Such a score carries no reason, so neither the UI nor the self-check can tell it
# apart from "the solution really is bad", which is why the self-check calls it out separately.
SENTINEL_SCORES = (-1_000_000.0, -1_000_000_000.0, -999_999.0, -9_999_999.0)
BIG_NEGATIVE = -1e5      # how long at most to wait while a bad candidate hangs without returning
REQUIRED_MODULES = ('openai', 'yaml', 'numpy', 'tqdm', 'dacite')
MIN_PYTHON = (3, 10)
MARK_START = 'EVOLVE-BLOCK-START'
MARK_END = 'EVOLVE-BLOCK-END'


def _check(checks: list[dict[str, Any]], check_id: str, label: str, level: str, detail: str) -> None:
    checks.append({'id': check_id, 'label': label, 'level': level, 'ok': level != 'fail', 'detail': detail})


def _short(error: BaseException) -> str:
    frame = traceback.extract_tb(error.__traceback__)[-1:] or [None]
    where = ''
    if frame and frame[0] is not None:
        where = f' ({os.path.basename(frame[0].filename)}:{frame[0].lineno})'
    return f'{type(error).__name__}: {error}{where}'[:600]


def _apply_dotenv(paths: dict[str, Any]) -> None:
    """Load the .env of the workspace that owns the run directory into the environment.

    In OpenEvolve 0.4.x ``${VAR}`` is resolved only from the process environment and no longer
    looks for ``.env`` on its own; the plugin's sidecar and self-check both load it first on its
    behalf.
    """
    explicit = os.environ.get('OPENEVOLVE_DOTENV')
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    try:
        with open(paths['run.json'], 'r', encoding='utf-8') as handle:
            workspace = json.load(handle).get('workspace') or ''
    except Exception:
        workspace = ''
    if workspace:
        candidates.append(os.path.join(workspace, '.env'))
    for candidate in candidates:
        if not candidate or not os.path.isfile(candidate):
            continue
        try:
            with open(candidate, 'r', encoding='utf-8') as handle:
                lines = handle.read().splitlines()
        except OSError:
            continue
        for line in lines:
            text = line.strip()
            if not text or text.startswith('#'):
                continue
            if text.lower().startswith('export '):
                text = text[7:].lstrip()
            if '=' not in text:
                continue
            key, _, raw = text.partition('=')
            key = key.strip()
            value = raw.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1]
            if key and key not in os.environ:
                os.environ[key] = value


def _load_module(name: str, path: str):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f'cannot load {path}')
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def _timeout(_signum, _frame):
    raise TimeoutError(f'smoke evaluation exceeded {SMOKE_TIMEOUT_SECONDS}s')


def _numeric(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _score_of(result: Any) -> float | None:
    """Score of an evaluation result: prefer combined_score, fall back to the largest numeric field."""
    if isinstance(result, dict):
        score = _numeric(result.get('combined_score'))
        if score is not None:
            return score
        numeric = [value for value in result.values() if _numeric(value) is not None]
        return max(numeric) if numeric else None
    return _numeric(result)


def _target_score(paths: dict[str, str]) -> float | None:
    """Return the stop target set in run.json, or None when it is unset or unreadable."""
    try:
        with open(paths['run.json'], 'r', encoding='utf-8') as handle:
            goal = json.load(handle).get('goal') or {}
    except Exception:
        return None
    value = goal.get('targetScore')
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


@contextlib.contextmanager
def _temp_copy(program_path: str):
    """Copy the candidate program to the system temp directory before handing it to the evaluator.

    Every iteration OpenEvolve first writes a ``tempfile.NamedTemporaryFile`` and then calls the
    evaluator (site-packages/openevolve/evaluator.py:286), so at run time ``program_path.parent``
    is a temp directory, not the run directory. The self-check evaluates the same way, which
    surfaces early an evaluator that "looks for dependencies / data next to the candidate": that
    style returns a failure sentinel here, and in a run it gives every iteration the same lowest
    score.
    """
    directory = tempfile.mkdtemp(prefix='dsh-openevolve-candidate-')
    target = os.path.join(directory, os.path.basename(program_path))
    try:
        shutil.copyfile(program_path, target)
        yield target
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def _evaluate_probe(evaluator: Any, program_path: str, timeout: int) -> dict[str, Any]:
    """Call evaluate once the way OpenEvolve does, recording "raised / timed out / score" separately."""
    previous = signal.signal(signal.SIGALRM, _timeout)
    signal.alarm(timeout)
    started = time.monotonic()
    outcome: dict[str, Any] = {
        'score': None, 'error': '', 'elapsed': 0.0, 'timed_out': False, 'keys': [], 'failure': '',
    }
    try:
        result = evaluator.evaluate(program_path)
        outcome['score'] = _score_of(result)
        if isinstance(result, dict):
            outcome['keys'] = sorted(str(key) for key in result)[:8]
            # The evaluator said "this program does not run / is infeasible" itself, so ignore the
            # score: when failure sentinels (like -1e6) mix with real scores, evolution believes it
            # keeps improving.
            reported = result.get('error')
            if isinstance(reported, str) and reported.strip():
                outcome['failure'] = reported.strip()[:600]
            elif result.get('feasible') is False:
                outcome['failure'] = 'the evaluator marked it infeasible (feasible=false)'
    except TimeoutError:
        outcome['timed_out'] = True
    except Exception as error:  # noqa: BLE001 - the raise itself is the finding
        outcome['error'] = _short(error)
    finally:
        outcome['elapsed'] = time.monotonic() - started
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
    return outcome


def _block_spans(text: str) -> list[tuple[int, int]]:
    """(START, END) line numbers paired in order of appearance; an unpaired END is (-1, line number)."""
    spans: list[tuple[int, int]] = []
    open_at: int | None = None
    for number, line in enumerate(text.splitlines(), start=1):
        if MARK_START in line:
            if open_at is not None:
                return []  # nested: let the caller report it
            open_at = number
        elif MARK_END in line:
            if open_at is None:
                spans.append((-1, number))
            else:
                spans.append((open_at, number))
                open_at = None
    if open_at is not None:
        spans.append((open_at, -1))
    return spans


def _check_dependencies(run_dir: str, paths: dict[str, str]) -> tuple[str, str]:
    """Whether the imports of the seed program and the evaluator all resolve: local modules in the
    run directory, third-party packages in the evolution interpreter.

    prepare copies imported workspace modules into the run directory; this checks the copied result
    and any imports added afterwards. Third-party packages are decided with find_spec of the
    current interpreter (the one used for evolution), so a package installed in the development
    environment but missing from the evolution environment shows up here.
    """
    script_dir = os.path.dirname(os.path.abspath(__file__))
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    from deps import scan

    try:
        with open(paths['run.json'], 'r', encoding='utf-8') as handle:
            meta = json.load(handle)
    except Exception:  # noqa: BLE001 - missing run.json is reported by other checks
        meta = {}
    workspace = str(meta.get('workspace') or '')
    recorded = [str(item.get('path')) for item in meta.get('dependencies') or [] if isinstance(item, dict)]

    roots = [run_dir]
    if workspace and os.path.isdir(workspace):
        roots.append(workspace)
    report = scan([paths['initial_program.py'], paths['evaluator.py']], roots)

    missing_recorded = [name for name in recorded if not os.path.isfile(os.path.join(run_dir, name))]
    local_missing: list[str] = []
    local_guarded_missing: list[str] = []
    third_missing: list[str] = []
    relative: list[str] = []
    resolvable = 0
    run_root = os.path.abspath(run_dir) + os.sep
    workspace_root = os.path.abspath(workspace) + os.sep if workspace else ''
    for item in report['imports']:
        if item['stdlib']:
            continue
        if item['relative']:
            # The seed program is loaded as a single file; any relative import fails at run time, so there is no point in checking whether it resolves
            relative.append(item['name'])
            continue
        resolved = item['resolved']
        if resolved:
            absolute = os.path.abspath(resolved['path'])
            if absolute.startswith(run_root) or not workspace_root or not absolute.startswith(workspace_root):
                resolvable += 1
            elif item['guarded']:
                local_guarded_missing.append(item['name'])
            else:
                local_missing.append(item['name'])
            continue
        if item['installed']:
            resolvable += 1
        else:
            third_missing.append(item['name'])

    if missing_recorded:
        return 'fail', f"Dependencies recorded in run.json are missing from the run directory: {', '.join(missing_recorded[:5])}; prepare again, or copy these files back into the run directory"
    if local_missing:
        return 'fail', f"Local modules exist only in the workspace, not in the run directory: {', '.join(local_missing[:5])}; dependency copying only happens during prepare, so imports added later need their files copied by hand"
    notes: list[str] = []
    level = 'ok'
    if third_missing:
        level = 'warn'
        notes.append(f"Missing from the evolution interpreter: {', '.join(third_missing[:6])} (working in the development environment does not mean it is installed in the evolution environment)")
    if local_guarded_missing:
        level = 'warn'
        notes.append(f"Imported only inside try and absent from the run directory: {', '.join(local_guarded_missing[:4])} (a fallback branch may handle the dependency)")
    if relative:
        level = 'warn'
        notes.append(f"Relative imports in use: {', '.join(relative[:4])} (the seed program is loaded as a single file, so in-package relative imports do not work)")
    if report['parse_errors']:
        level = 'warn' if level == 'ok' else level
        notes.append('; '.join(f"{item['file']}: {item['error']}" for item in report['parse_errors'][:2]))
    if not notes:
        notes.append(
            f'All {resolvable} imports resolve in the run directory or the evolution interpreter'
            if resolvable else 'Neither file has local or third-party imports'
        )
    return level, '; '.join(notes)


def run(run_dir: str) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    paths = {
        'initial_program.py': os.path.join(run_dir, 'initial_program.py'),
        'evaluator.py': os.path.join(run_dir, 'evaluator.py'),
        'config.yaml': os.path.join(run_dir, 'config.yaml'),
        'run.json': os.path.join(run_dir, 'run.json'),
    }

    # 1. All three required files are present ————————————————————————————————
    required = ('initial_program.py', 'evaluator.py', 'config.yaml')
    missing = [name for name in required if not os.path.isfile(paths[name])]
    empty = [name for name in required if os.path.isfile(paths[name]) and os.path.getsize(paths[name]) == 0]
    _check(checks, 'files', 'Run directory files present', 'fail' if missing or empty else 'ok',
           'ok' if not missing and not empty else f'missing={missing} empty={empty}')

    initial_text = ''
    try:
        with open(paths['initial_program.py'], 'r', encoding='utf-8') as handle:
            initial_text = handle.read()
    except OSError:
        pass

    # 2. Python syntax ———————————————————————————————————————————————————————
    syntax_errors = []
    for name in ('initial_program.py', 'evaluator.py'):
        path = paths[name]
        if not os.path.isfile(path):
            continue
        try:
            with open(path, 'r', encoding='utf-8') as handle:
                compile(handle.read(), path, 'exec')
        except Exception as error:  # noqa: BLE001 - syntax error text is the finding
            syntax_errors.append(f'{name}: {_short(error)}')
    _check(checks, 'syntax', 'Python syntax', 'fail' if syntax_errors else 'ok',
           '; '.join(syntax_errors) or 'ok')

    # 3. EVOLVE markers: paired, not nested, block has code, block code compiles ————
    evolve_level, evolve_detail = 'ok', 'ok'
    if not initial_text:
        evolve_level, evolve_detail = 'fail', 'initial_program.py cannot be read'
    else:
        start_count = initial_text.count(MARK_START)
        end_count = initial_text.count(MARK_END)
        spans = _block_spans(initial_text)
        if start_count == 0:
            evolve_level = 'fail'
            evolve_detail = f'Missing # {MARK_START}: OpenEvolve cannot locate the mutable region (diff mode depends on this marker)'
        elif start_count != end_count:
            evolve_level = 'fail'
            evolve_detail = f'Markers are not paired: {start_count} START / {end_count} END'
        elif not spans or any(start == -1 or end == -1 for start, end in spans):
            evolve_level = 'fail'
            evolve_detail = 'Markers are nested or out of order (START must come before END)'
        else:
            lines = initial_text.splitlines()
            problems = []
            for start, end in spans:
                body = '\n'.join(lines[start:end - 1])
                if not body.strip():
                    problems.append(f'The block at lines {start}-{end} is empty')
                    continue
                try:
                    compile(body, 'evolve-block', 'exec')
                except SyntaxError:
                    # A block that is a fragment (e.g. only a function body) cannot compile on its own; not an error
                    continue
            if problems:
                evolve_level = 'fail'
                evolve_detail = '; '.join(problems)
            else:
                evolve_detail = f'{len(spans)} block(s), {sum(end - start - 1 for start, end in spans)} lines of evolvable code'
    _check(checks, 'evolve_block', 'EVOLVE-BLOCK markers', evolve_level, evolve_detail)

    # 4. Interpreter and dependencies ————————————————————————————————————————
    runtime_level = 'ok'
    runtime_detail = f'Python {sys.version.split()[0]}'
    if sys.version_info < MIN_PYTHON:
        runtime_level = 'fail'
        runtime_detail += f' (OpenEvolve requires >= {MIN_PYTHON[0]}.{MIN_PYTHON[1]})'
    absent = []
    for module_name in REQUIRED_MODULES:
        try:
            __import__(module_name)
        except Exception:  # noqa: BLE001 - absence is the finding
            absent.append(module_name)
    version = ''
    try:
        import openevolve  # noqa: F401

        version = getattr(getattr(openevolve, '_version', None), '__version__', '') or ''
    except Exception as error:  # noqa: BLE001
        absent.append(f'openevolve ({_short(error)})')
    if absent:
        runtime_level = 'fail'
        runtime_detail += f'; missing {absent}'
    elif version:
        supported = version.split('.')[:2]
        if '.'.join(supported) not in ('0.3', '0.4'):
            runtime_level = 'warn'
            runtime_detail += f'; OpenEvolve {version} is unverified (the plugin targets 0.3.x / 0.4.x)'
        else:
            runtime_detail += f'; OpenEvolve {version}'
    _check(checks, 'runtime', 'Interpreter and dependencies', runtime_level, runtime_detail)

    # 5. Evaluator contract ——————————————————————————————————————————————————
    evaluator = None
    contract_level, contract_detail = 'ok', 'ok'
    try:
        evaluator = _load_module('run_evaluator', paths['evaluator.py'])
        entry = getattr(evaluator, 'evaluate', None)
        if not callable(entry):
            contract_level = 'fail'
            contract_detail = 'evaluator.py has no callable evaluate(program_path)'
        else:
            try:
                import inspect

                signature = inspect.signature(entry)
                positional = [
                    name for name, parameter in signature.parameters.items()
                    if parameter.default is inspect.Parameter.empty
                    and parameter.kind in (parameter.POSITIONAL_ONLY, parameter.POSITIONAL_OR_KEYWORD)
                ]
                if len(positional) > 1:
                    contract_level = 'fail'
                    contract_detail = f'evaluate requires {len(positional)} required positional parameters ({positional}); the contract is evaluate(program_path)'
                elif signature.return_annotation is str:
                    contract_level = 'warn'
                    contract_detail = 'evaluate is annotated to return str; OpenEvolve needs a dict containing combined_score'
            except (TypeError, ValueError):
                pass
    except Exception as error:  # noqa: BLE001
        contract_level = 'fail'
        contract_detail = _short(error)
    _check(checks, 'evaluator_contract', 'Evaluator contract', contract_level, contract_detail)

    # 6. Dependencies and environment: local modules must be copied into the run directory, third-party packages must be importable in the evolution interpreter ————
    deps_level, deps_detail = 'ok', 'ok'
    try:
        deps_level, deps_detail = _check_dependencies(run_dir, paths)
    except Exception as error:  # noqa: BLE001 - a failed probe still reports
        deps_level, deps_detail = 'warn', f'Dependency check could not complete: {_short(error)}'
    _check(checks, 'dependencies', 'Dependencies and environment', deps_level, deps_detail)

    # 7. Whether the config can actually run (including two pitfalls we hit) ————
    config = None
    config_level, config_detail = 'ok', 'ok'
    notes: list[str] = []
    try:
        from openevolve.config import load_config

        _apply_dotenv(paths)
        config = load_config(paths['config.yaml'])
        budget = int(getattr(config, 'max_iterations', 0) or 0)
        if budget <= 0:
            config_level = 'fail'
            notes.append('max_iterations must be >= 1')
        else:
            notes.append(f'{budget} iterations')
        llm_conf = getattr(config, 'llm', None)
        models = list(getattr(llm_conf, 'models', []) or [])
        model = models[0].name if models else ''
        if not model:
            config_level = 'fail'
            notes.append('llm.models is empty')
        if not (getattr(llm_conf, 'api_base', '') or '').strip():
            config_level = 'fail'
            notes.append('llm.api_base is empty')
        max_code = int(getattr(config, 'max_code_length', 0) or 0)
        initial_size = len(initial_text)
        if max_code and initial_size:
            if initial_size > max_code:
                config_level = 'fail'
                notes.append(f'Seed program is {initial_size} characters > max_code_length {max_code}; every candidate will exceed the length limit')
            elif max_code < 1000:
                config_level = 'warn'
                notes.append(f'max_code_length is only {max_code}; a slight growth in length exceeds it')
        checkpoint = int(getattr(config, 'checkpoint_interval', 0) or 0)
        if budget and checkpoint and checkpoint > budget:
            config_level = 'warn' if config_level != 'fail' else config_level
            notes.append(f'checkpoint_interval {checkpoint} > budget {budget}, so this run leaves no checkpoint (it cannot be resumed)')
        if getattr(config, 'cascade_evaluation', False):
            missing_stage = [name for name in ('evaluate_stage1',) if not callable(getattr(evaluator, name, None))]
            if isinstance(evaluator, object) and missing_stage:
                notes.append('cascade_evaluation is on but the evaluator has no evaluate_stage1; falling back to single-stage evaluation')
        config_detail = '; '.join(notes)
    except Exception as error:  # noqa: BLE001
        config_level = 'fail'
        config_detail = _short(error)
    _check(checks, 'config', 'Config parsing', config_level, config_detail)

    # 8. Seed program smoke evaluation ———————————————————————————————————————
    smoke_level, smoke_detail = 'fail', 'skipped: evaluator contract did not pass'
    seed_score: float | None = None
    seed_elapsed = 0.0
    smoke_keys: list[str] = []
    smoke_failure = ''
    if evaluator is not None and contract_level != 'fail':
        started = time.monotonic()
        # Same as OpenEvolve: evaluate the temp copy, not the file in the run directory.
        with _temp_copy(paths['initial_program.py']) as candidate:
            outcome = _evaluate_probe(evaluator, candidate, SMOKE_TIMEOUT_SECONDS)
        seed_elapsed = outcome['elapsed']
        smoke_keys = list(outcome['keys'])
        smoke_failure = outcome['failure']
        if outcome['timed_out']:
            smoke_detail = f'no result within {SMOKE_TIMEOUT_SECONDS}s'
        elif outcome['error']:
            smoke_detail = outcome['error']
        elif outcome['failure']:
            smoke_detail = f'the evaluator marked the seed program unusable: {outcome["failure"]}'
            if 'No module named' in smoke_detail or 'ModuleNotFoundError' in smoke_detail:
                smoke_detail += (
                    '; the candidate is evaluated as a temp copy (OpenEvolve behavior), so import '
                    'dependencies relative to the directory of evaluator.py, not the directory of the candidate file'
                )
        elif outcome['score'] is None:
            smoke_detail = 'the evaluation result has no numeric score'
        else:
            seed_score = outcome['score']
            smoke_level = 'ok'
            smoke_detail = f'combined_score={seed_score:.4f}'
        if smoke_level == 'ok':
            limit = float(getattr(getattr(config, 'evaluator', None), 'timeout', 60) or 60)
            smoke_detail += f', took {seed_elapsed:.1f}s'
            if seed_elapsed > limit * 0.5:
                smoke_level = 'warn'
                smoke_detail += f' (more than half of evaluator.timeout {limit:.0f}s; evolution will hit many timeouts)'
    _check(checks, 'smoke_eval', 'Seed program smoke evaluation', smoke_level, smoke_detail)

    # The main score must be called combined_score: without it OpenEvolve only logs one warning
    # and then falls back to a degraded selection, while the smoke evaluation falls back to "the
    # largest numeric field", which is why this is called out separately here.
    if smoke_level in ('ok', 'warn') and smoke_keys and 'combined_score' not in smoke_keys:
        for check in checks:
            if check['id'] == 'evaluator_contract':
                check['level'] = 'warn'
                check['ok'] = True
                check['detail'] = (
                    f'No combined_score in the evaluation result (only {smoke_keys}): OpenEvolve only warns, '
                    'and the main score must use this name, otherwise selection degrades'
                )

    # 9. Evaluator robustness against bad input ——————————————————————————————
    # Evolution keeps producing invalid candidates (syntax error, import failure, a run that never
    # ends). The evaluator must catch these and turn them into a low score; otherwise every invalid
    # candidate walks through OpenEvolve's full retry + timeout.
    robust_level, robust_detail = 'ok', 'not checked: seed program smoke evaluation did not pass'
    if seed_score is not None and evaluator is not None and contract_level != 'fail':
        if seed_elapsed > FAST_SEED_SECONDS:
            robust_level = 'ok'
            robust_detail = f'not checked: one seed evaluation takes {seed_elapsed:.1f}s, so there are no extra invalid-input probes'
        else:
            probe_dir = os.path.join(run_dir, '.dsh', 'selfcheck')
            cases: list[tuple[str, str, int]] = [
                ('syntax error', 'def broken(:\n    pass\n', 10),
                ('crash on import', 'raise RuntimeError("selfcheck: this program cannot be imported")\n', 10),
            ]
            # Only test "hangs without returning" on fast evaluators: a slow evaluator already exceeds this limit, so nothing is learned.
            if seed_elapsed < PROBE_HANG_SECONDS:
                cases.append(('does not return for a long time', 'import time\ntime.sleep(3600)\n', PROBE_HANG_SECONDS))
            findings: list[str] = []
            worst = 'ok'
            try:
                os.makedirs(probe_dir, exist_ok=True)
                probe_path = os.path.join(probe_dir, 'probe.py')
                for label, source, timeout in cases:
                    with open(probe_path, 'w', encoding='utf-8') as handle:
                        handle.write(source)
                    outcome = _evaluate_probe(evaluator, probe_path, timeout)
                    if outcome['timed_out']:
                        worst = 'warn'
                        if label == 'does not return for a long time':
                            findings.append(
                                f'{label}: no result within {timeout}s and the evaluator sets no timeout of its own; an invalid candidate occupies the worker until evaluator.timeout'
                            )
                        else:
                            findings.append(f'{label}: no result within {timeout}s')
                        continue
                    if outcome['error']:
                        worst = 'warn'
                        findings.append(
                            f'{label}: raised {outcome["error"][:140]}; OpenEvolve records 0 after retrying, so every invalid candidate burns one full retry cycle'
                        )
                        continue
                    if outcome['score'] is None:
                        worst = 'warn'
                        findings.append(f'{label}: no numeric score in the result')
                        continue
                    if seed_score > 0 and outcome['score'] >= seed_score:
                        worst = 'warn'
                        findings.append(
                            f'{label}: score {outcome["score"]:.4f} is not below the seed {seed_score:.4f}, so the score is insensitive to code changes'
                        )
                robust_level = worst
                robust_detail = '; '.join(findings) if findings else 'Every invalid program returned a low score without raising'
            except Exception as error:  # noqa: BLE001
                robust_level = 'warn'
                robust_detail = _short(error)
            finally:
                shutil.rmtree(probe_dir, ignore_errors=True)
    _check(checks, 'evaluator_robust', 'Evaluator robustness against bad input', robust_level, robust_detail)

    # 10. Reproducibility ————————————————————————————————————————————————————
    repeat_level, repeat_detail = 'ok', 'not checked: seed program smoke evaluation did not pass'
    if seed_score is not None and evaluator is not None and contract_level != 'fail':
        if seed_elapsed > SLOW_SEED_SECONDS:
            repeat_level = 'ok'
            repeat_detail = f'not checked: one seed evaluation takes {seed_elapsed:.1f}s, so it is not re-evaluated'
        else:
            with _temp_copy(paths['initial_program.py']) as candidate:
                outcome = _evaluate_probe(evaluator, candidate, SMOKE_TIMEOUT_SECONDS)
            if outcome['timed_out'] or outcome['error'] or outcome['score'] is None:
                repeat_level = 'warn'
                repeat_detail = 'the second evaluation produced no score: ' + (
                    'timed out' if outcome['timed_out'] else (outcome['error'] or 'no numeric score in the result')
                )[:140]
            else:
                drift = abs(outcome['score'] - seed_score)
                tolerance = 1e-9 * max(1.0, abs(seed_score))
                if drift > tolerance:
                    repeat_level = 'warn'
                    repeat_detail = (
                        f'The same program scored {seed_score:.6f} and {outcome["score"]:.6f} (difference {drift:.3g}): '
                        'the score is not reproducible, so selection rests on random noise; fix the random seed and disable non-deterministic operators'
                    )
                else:
                    repeat_detail = f'both runs gave {seed_score:.6f}'
    _check(checks, 'reproducible', 'Reproducibility', repeat_level, repeat_detail)

    # 11. Score sanity ———————————————————————————————————————————————————————
    # Only unit-independent judgements: is it a finite number, does it start at 0, has it already
    # reached the stop target. Do not guess "what the upper bound is": combined_score need not be
    # normalized, and a value like 2.635 is perfectly normal.
    sanity_level, sanity_detail = 'ok', 'not checked: seed program smoke evaluation did not pass'
    if seed_score is not None:
        if isinstance(seed_score, bool) or not isinstance(seed_score, (int, float)) \
                or math.isnan(seed_score) or math.isinf(seed_score):
            sanity_level = 'fail'
            sanity_detail = f'Seed score is not a finite number: {seed_score!r}'
        else:
            target = _target_score(paths)
            if target is not None and seed_score >= target:
                sanity_level = 'warn'
                sanity_detail = (
                    f'Seed score {seed_score:g} already meets the stop target {target:g}: '
                    'the run ends immediately after starting and cannot use its full budget; raise the target or confirm this is intended'
                )
            elif seed_score in SENTINEL_SCORES and not smoke_failure \
                    and 'error' not in smoke_keys and 'feasible' not in smoke_keys:
                sanity_level = 'fail'
                sanity_detail = (
                    f'Seed score {seed_score:g} is the evaluator\'s failure sentinel score and the result carries no error/feasible explanation: '
                    '"the program did not run at all" cannot be told apart from "the solution really is bad". Write the failure reason into '
                    '{"error": "..."} or set "feasible": false in the evaluator instead of collapsing a failure into one lowest score'
                )
            elif isinstance(seed_score, (int, float)) and seed_score <= BIG_NEGATIVE \
                    and float(seed_score).is_integer() and not smoke_failure:
                sanity_level = 'warn'
                sanity_detail = (
                    f'Seed score {seed_score:g} is a large integer value that looks like a penalty reserved for failures: '
                    'if it is a failure sentinel, return error/feasible to explain it; if it is a real scale, ignore this'
                )
            elif seed_score == 0:
                sanity_level = 'warn'
                sanity_detail = (
                    'Seed score is 0: the first iterations can only improve from 0; '
                    'ignore this if it is inherent to the task, otherwise the seed program should earn a positive score first'
                )
            else:
                sanity_detail = f'Seed score is {seed_score:g}, a finite number'
    _check(checks, 'score_sanity', 'Score sanity', sanity_level, sanity_detail)

    # 12. LLM connectivity ———————————————————————————————————————————————————
    llm_level, llm_detail = 'ok', 'ok'
    try:
        if config is None:
            from openevolve.config import load_config

            _apply_dotenv(paths)
            config = load_config(paths['config.yaml'])
        llm_conf = getattr(config, 'llm', None)
        key = getattr(llm_conf, 'api_key', None) or ''
        base = getattr(llm_conf, 'api_base', None) or ''
        models = list(getattr(llm_conf, 'models', []) or [])
        model = models[0].name if models else ''
        if not isinstance(key, str) or len(key.strip()) < 8:
            llm_level, llm_detail = 'fail', 'llm.api_key in config.yaml is empty or was not substituted from the environment'
        elif not base:
            llm_level, llm_detail = 'fail', 'config.yaml has no llm.api_base'
        else:
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            import llm_probe

            probe = llm_probe.probe(base, key, model)
            llm_level, llm_detail = probe['level'], probe['detail']
    except Exception as error:  # noqa: BLE001
        llm_level, llm_detail = 'fail', _short(error)
    _check(checks, 'llm', 'LLM configuration and connectivity', llm_level, llm_detail)

    warnings = sum(1 for check in checks if check['level'] == 'warn')
    return {
        'ok': all(check['ok'] for check in checks),
        'warnings': warnings,
        'checks': checks,
    }


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(json.dumps({'ok': False, 'warnings': 0, 'checks': [
            {'id': 'usage', 'label': 'Invocation', 'level': 'fail', 'ok': False, 'detail': 'usage: selfcheck.py <run_dir>'},
        ]}))
        return 2
    run_dir = os.path.abspath(argv[1])
    os.chdir(run_dir)
    if run_dir not in sys.path:
        sys.path.insert(0, run_dir)
    try:
        report = run(run_dir)
    except Exception as error:  # noqa: BLE001 - a crash is still a report
        report = {'ok': False, 'warnings': 0, 'checks': [
            {'id': 'internal', 'label': 'Internal self-check error', 'level': 'fail', 'ok': False, 'detail': _short(error)},
        ]}
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
