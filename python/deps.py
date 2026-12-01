"""Split the imports of a program into "local files / standard library / third-party packages".

Two places share the same implementation:
  * prepare: workspace files imported by the seed program must be copied verbatim into the run directory;
  * the validate `dependencies` check: whether these imports resolve in both the run directory and the evolution interpreter.

Usage: read JSON from stdin, write JSON to stdout.

Input::

    {"files": ["initial_program.py", "evaluator.py"], "roots": ["/path/to/run", "/path/to/ws"]}

``roots`` is used in order to resolve local modules: first look for ``<root>/<name>.py``, then
``<root>/<name>/__init__.py``. The output has one record per top-level module:

    {"name": "helper", "relative": false, "guarded": false,
     "files": ["initial_program.py"],
     "resolved": {"kind": "file", "path": "/ws/algo/helper.py", "root": "/ws/algo"},
     "installed": true, "stdlib": false}

``guarded`` means the import appears inside a ``try`` body: a missing module usually has a
fallback branch, so the self-check only warns. Source files that cannot be parsed go into
``parse_errors`` and do not abort the remaining files.
"""

from __future__ import annotations

import ast
import importlib.util
import json
import os
import sys
from typing import Any


class _ImportVisitor(ast.NodeVisitor):
    """Collect top-level module names and whether the import sits inside a try body."""

    def __init__(self) -> None:
        self.items: list[tuple[str, bool, bool]] = []
        self._guard_depth = 0

    def _add(self, name: str, relative: bool) -> None:
        if name:
            self.items.append((name, relative, self._guard_depth > 0))

    def visit_Import(self, node: ast.Import) -> None:
        for alias in node.names:
            self._add(alias.name.split('.')[0], False)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        relative = bool(node.level)
        module = node.module or ''
        self._add(module.split('.')[0], relative)
        if not module:
            # from . import x: the module name lives in names; also a relative import
            for alias in node.names:
                self._add(alias.name.split('.')[0], True)

    def visit_Try(self, node: ast.Try) -> None:
        self._guard_depth += 1
        for child in node.body:
            self.visit(child)
        self._guard_depth -= 1
        for child in node.handlers + node.orelse + node.finalbody:
            self.visit(child)


def _resolve(name: str, roots: list[str]) -> dict[str, str] | None:
    for root in roots:
        candidate = os.path.join(root, name)
        if os.path.isfile(candidate + '.py'):
            return {'kind': 'file', 'path': candidate + '.py', 'root': root}
        if os.path.isfile(os.path.join(candidate, '__init__.py')):
            return {'kind': 'package', 'path': candidate, 'root': root}
    return None


def _installed(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError, AttributeError):
        return False


def scan(files: list[str], roots: list[str]) -> dict[str, Any]:
    stdlib = getattr(sys, 'stdlib_module_names', frozenset())
    merged: dict[str, dict[str, Any]] = {}
    parse_errors: list[dict[str, str]] = []

    for file_path in files:
        try:
            with open(file_path, 'r', encoding='utf-8') as handle:
                tree = ast.parse(handle.read(), filename=file_path)
        except (OSError, SyntaxError, UnicodeDecodeError) as error:
            parse_errors.append({'file': os.path.basename(file_path), 'error': f'{type(error).__name__}: {error}'})
            continue

        visitor = _ImportVisitor()
        visitor.visit(tree)
        local_roots = [os.path.dirname(os.path.abspath(file_path)), *roots]
        for name, relative, guarded in visitor.items:
            entry = merged.setdefault(name, {
                'name': name,
                'relative': relative,
                'guarded': guarded,
                'files': [],
                'resolved': None,
                'installed': False,
                'stdlib': name in stdlib,
            })
            entry['relative'] = entry['relative'] or relative
            entry['guarded'] = entry['guarded'] and guarded
            if os.path.basename(file_path) not in entry['files']:
                entry['files'].append(os.path.basename(file_path))
            if entry['resolved'] is None and not entry['stdlib']:
                entry['resolved'] = _resolve(name, local_roots)
            if entry['resolved'] is None and not entry['stdlib']:
                entry['installed'] = _installed(name)

    return {'imports': list(merged.values()), 'parse_errors': parse_errors}


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        print(json.dumps({'imports': [], 'parse_errors': [{'file': '', 'error': str(error)}]}))
        return 0

    files = [str(item) for item in payload.get('files') or []]
    roots = [str(item) for item in payload.get('roots') or []]
    print(json.dumps(scan(files, roots), ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
