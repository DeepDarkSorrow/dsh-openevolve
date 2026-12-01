"""Report what one interpreter can do for an OpenEvolve run.

Invoked as ``probe.py`` by an interpreter the user selected; prints one JSON
object on stdout and never raises: a missing piece is a fact for the report,
not a failure of the probe.
"""

from __future__ import annotations

import json
import sys

REQUIRED = ('openai', 'yaml', 'numpy', 'tqdm', 'dacite')
OPTIONAL = ('torch', 'scikit-learn', 'scipy', 'pandas', 'flask')


def _version_of(module_name: str) -> str | None:
    try:
        module = __import__(module_name)
    except Exception:
        return None
    version = getattr(module, '__version__', None)
    if version is None:
        try:
            from importlib.metadata import version as dist_version

            version = dist_version(module_name)
        except Exception:
            version = 'unknown'
    return str(version)


def main() -> int:
    packages = {}
    missing = []
    for name in REQUIRED + OPTIONAL:
        version = _version_of(name)
        packages[name] = version
        if version is None and name in REQUIRED:
            missing.append(name)

    openevolve = None
    try:
        import openevolve  # noqa: F401
        from importlib.metadata import version as dist_version

        openevolve = {
            'version': str(dist_version('openevolve')),
            'root': __import__('os').path.dirname(__import__('os').path.dirname(
                __import__('openevolve').__file__)),
        }
    except Exception as error:  # noqa: BLE001 - any failure means "unusable here"
        openevolve = {'version': None, 'root': None, 'error': f'{type(error).__name__}: {error}'}
    if openevolve.get('version') is None and 'openevolve' not in missing:
        missing.append('openevolve')

    print(json.dumps({
        'executable': sys.executable,
        'pythonVersion': sys.version.split()[0],
        'packages': packages,
        'missing': missing,
        'openevolve': openevolve,
    }))
    return 0


if __name__ == '__main__':
    sys.exit(main())
