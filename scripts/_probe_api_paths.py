import os
import re

root = r"C:\Users\micha\AppData\Roaming\Python\Python314\site-packages\pieces\_vendor\pieces_os_client\api"
files = [
    "assets_api.py",
    "asset_api.py",
    "search_api.py",
    "workstream_events_api.py",
    "workstream_event_api.py",
    "workstream_summaries_api.py",
    "workstream_summary_api.py",
    "workstream_api.py",
    "qgpt_api.py",
    "annotations_api.py",
]
for fn in files:
    text = open(os.path.join(root, fn), encoding="utf-8", errors="replace").read()
    paths = sorted(set(re.findall(r"resource_path\s*=\s*['\"]([^'\"]+)['\"]", text)))
    print("====", fn)
    for p in paths:
        print(" ", p)
