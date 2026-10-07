import os
import re

root = r"C:\Users\micha\AppData\Roaming\Python\Python314\site-packages\pieces\_vendor\pieces_os_client\api"
files = [
    "assets_api.py",
    "search_api.py",
    "workstream_events_api.py",
    "workstream_summaries_api.py",
    "annotations_api.py",
]
needles = ("search", "identifier", "full_text", "batch")
for fn in files:
    text = open(os.path.join(root, fn), encoding="utf-8", errors="replace").read()
    print("\n========", fn)
    for m in re.finditer(r"def ([a-zA-Z0-9_]+)\((.*?)\):", text, re.S):
        name = m.group(1)
        if name.startswith("_"):
            continue
        if not any(n in name.lower() for n in needles):
            continue
        sig = re.sub(r"\s+", " ", m.group(2))[:500]
        print(f"\nDEF {name}({sig})")
        # following docstring resource path nearby
        start = m.end()
        chunk = text[start : start + 1800]
        paths = re.findall(r"resource_path\s*=\s*['\"]([^'\"]+)['\"]", chunk)
        params = re.findall(r"query_params\[['\"]([^'\"]+)['\"]\]", chunk)
        print("  path", paths[:3], "query", params[:20])
