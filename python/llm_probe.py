"""Cheap authenticated probe of an OpenAI-compatible LLM endpoint.

Both the pre-flight self-check and the sidecar call this before spending an
evolution round: a key that the endpoint rejects must surface in about a second
as a readable message, not after every round has burned its four retries.

The probe prefers ``GET {api_base}/models``, which is authenticated but costs no
tokens. Only when the endpoint has no such route (404/405) does it fall back to
a one-token ``POST {api_base}/chat/completions``.

The probe never raises and never prints or returns the API key: the caller gets
``{"level": "ok"|"warn"|"fail", "ok": bool, "detail": str, "status": int|None}``.
``fail`` means "this configuration cannot work"; ``warn`` means "could not
verify right now, let the run try".
"""

from __future__ import annotations

import json
import socket
import ssl
import time
from typing import Any, Dict, Optional, Tuple
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

DEFAULT_TIMEOUT = 8.0
_PROBE_PROMPT = "ping"


def _result(level: str, detail: str, status: Optional[int] = None) -> Dict[str, Any]:
    return {"level": level, "ok": level != "fail", "detail": detail, "status": status}


def _message(raw: bytes) -> str:
    """Best-effort human text out of an error body (never the request headers)."""
    text = (raw or b"").decode("utf-8", "replace").strip()
    try:
        data = json.loads(text)
    except Exception:
        return " ".join(text.split())[:300]
    if isinstance(data, dict):
        error = data.get("error")
        if isinstance(error, dict):
            text = str(error.get("message") or error.get("type") or error)
        elif error:
            text = str(error)
        else:
            text = str(data.get("message") or data.get("detail") or "")
    return " ".join(str(text).split())[:300]


def _model_names(raw: bytes) -> list[str]:
    try:
        data = json.loads((raw or b"").decode("utf-8", "replace"))
    except Exception:
        return []
    items = data.get("data") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return []
    names = []
    for item in items:
        name = item.get("id") if isinstance(item, dict) else None
        if isinstance(name, str) and name:
            names.append(name)
    return names


def _request(url: str, key: str, payload: Optional[bytes], timeout: float) -> Tuple[Optional[int], bytes, Optional[BaseException]]:
    headers = {
        "Authorization": f"Bearer {key}",
        "Accept": "application/json",
        "User-Agent": "dsh-openevolve/probe",
    }
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = payload
    request = Request(url, data=data, headers=headers, method="POST" if data else "GET")
    try:
        with urlopen(request, timeout=timeout) as response:  # noqa: S310 - scheme checked by caller
            return response.status, response.read(), None
    except HTTPError as error:
        try:
            body = error.read()
        except Exception:
            body = b""
        return error.code, body, None
    except (URLError, TimeoutError, socket.timeout, ssl.SSLError, OSError) as error:
        return None, b"", error


def _network_detail(host: str, error: Optional[BaseException]) -> str:
    reason = getattr(error, "reason", error)
    return f"Cannot connect to {host}: {reason}"[:300]


def probe(api_base: str, api_key: str, model: str = "", timeout: float = DEFAULT_TIMEOUT) -> Dict[str, Any]:
    """Check that ``api_key`` is accepted by ``api_base``. Never raises."""
    base = (api_base or "").strip().rstrip("/")
    key = (api_key or "").strip()
    model = (model or "").strip()

    if not base:
        return _result("fail", "llm.api_base is not configured")
    if not base.lower().startswith(("http://", "https://")):
        return _result("fail", f"api_base is not an http(s) URL: {base}")
    if not key:
        return _result("fail", "API key is empty: fill in a key under Settings in the sidebar, or clear the setting to use the workspace .env")
    if key.startswith("${") and key.endswith("}"):
        return _result("fail", f"api_key is still the placeholder {key}; the environment variable was not injected")

    parsed = urlparse(base)
    host = parsed.hostname or base
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return _result("fail", f"api_base has an invalid port: {base}")
    try:
        socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except OSError as error:
        return _result("fail", f"Cannot resolve {host}: {error}")

    started = time.monotonic()
    status, body, error = _request(f"{base}/models", key, None, timeout)
    # Some compatible gateways route /models differently; only fall through when
    # the route itself is missing, never when the key was rejected.
    if status in (404, 405):
        payload = json.dumps(
            {
                "model": model or "default",
                "messages": [{"role": "user", "content": _PROBE_PROMPT}],
                "max_tokens": 1,
                "stream": False,
            }
        ).encode("utf-8")
        status, body, error = _request(f"{base}/chat/completions", key, payload, timeout)

    elapsed = time.monotonic() - started
    where = f"{model or 'LLM'} @ {host}"

    if status is None:
        detail = _network_detail(host, error)
        if isinstance(getattr(error, "reason", error), socket.gaierror):
            return _result("fail", detail)
        return _result("warn", f"{detail} (auth probe did not finish within {elapsed:.1f}s; let the run try on its own first)")

    if status in (401, 403):
        return _result(
            "fail",
            f"API key rejected (HTTP {status}: {_message(body)}). Replace it with a valid API key under Settings in the sidebar, "
            "or clear the key and use the workspace .env",
            status,
        )
    if status == 200:
        names = _model_names(body)
        if model and names and model not in names:
            shown = ", ".join(names[:6]) + ("..." if len(names) > 6 else "")
            return _result(
                "warn",
                f"{where} authenticated, but the model list does not contain {model} (endpoint offers: {shown}); a wrong model name fails in the first iteration",
                status,
            )
        return _result("ok", f"{where} authenticated (HTTP 200, {elapsed:.1f}s)", status)
    if status == 429:
        return _result("warn", f"{where} authenticated but is rate limited (HTTP 429); retry later or use a quieter time", status)
    if status >= 500:
        return _result("warn", f"{where} endpoint is temporarily unavailable (HTTP {status}: {_message(body)})", status)
    if status == 404:
        message = _message(body)
        if model and any(word in message.lower() for word in ("model", "exist")):
            return _result("fail", f"Model {model} does not exist (HTTP 404: {message})", status)
        return _result("fail", f"API path does not exist (HTTP 404: {message}). Check whether api_base needs a trailing /v1", status)
    if status == 400:
        message = _message(body)
        lowered = message.lower()
        if model and ("model" in lowered or "not exist" in lowered or "invalid" in lowered):
            return _result("fail", f"Request rejected (HTTP 400: {message}). Check the model name {model} and api_base", status)
        return _result("warn", f"{where} auth request rejected (HTTP 400: {message}); let the run try on its own first", status)
    return _result("warn", f"{where} pre-check returned HTTP {status}: {_message(body)}", status)
