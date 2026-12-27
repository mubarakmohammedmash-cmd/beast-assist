#!/usr/bin/env python3
"""Inline engine.js into template.html -> dist/index.html (single self-contained file).

Vercel serves it as a plain static file; the Arena preview can render it too,
because there is nothing external to fetch.
"""
import pathlib
import sys

HERE = pathlib.Path(__file__).parent
tpl = (HERE / "template.html").read_text(encoding="utf-8")
engine = (HERE / "engine.js").read_text(encoding="utf-8")

if "{{ENGINE}}" not in tpl:
    sys.exit("template.html is missing the {{ENGINE}} placeholder")
if "</script>" in engine:
    sys.exit("engine.js contains </script> — it would break the inline block")

out = tpl.replace("{{ENGINE}}", engine)
target = HERE / "index.html"   # NOT dist/: that name is dropped from snapshots
target.write_text(out, encoding="utf-8")
print(f"wrote {target} ({len(out):,} bytes)")
