"""
verify_static_hygiene.py — Zero-dependency DOM & Bundle Hygiene Verifier for Command Web
========================================================================================
Architect: Cliff Finneyfrock ("cliffy")
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def verify_sources() -> dict:
    ui_src = (ROOT / "src" / "ui.mjs").read_text(encoding="utf-8")
    tpl_src = (ROOT / "src" / "template.html").read_text(encoding="utf-8")

    if ".innerHTML =" in ui_src or ".innerHTML+=" in ui_src:
        raise AssertionError("Unsafe innerHTML assignment detected in src/ui.mjs")
    if 'target="_blank"' in tpl_src and 'rel="noopener noreferrer"' not in tpl_src:
        raise AssertionError("target=_blank missing rel=noopener noreferrer in src/template.html")

    digest = hashlib.sha256((ui_src + tpl_src).encode("utf-8")).hexdigest()
    return {"status": "PASS", "source_sha256": digest}


if __name__ == "__main__":
    res = verify_sources()
    print(json.dumps(res))
    sys.exit(0)
