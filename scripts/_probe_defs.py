import os

root = r"C:\Users\micha\AppData\Roaming\Python\Python314\site-packages\pieces\_vendor\pieces_os_client\api"
files = [
    "assets_api.py",
    "search_api.py",
    "workstream_events_api.py",
    "workstream_summaries_api.py",
    "annotations_api.py",
]
for fn in files:
    path = os.path.join(root, fn)
    print("\n========", fn)
    with open(path, encoding="utf-8", errors="replace") as f:
        for i, line in enumerate(f, 1):
            if line.startswith("    def ") and not line.startswith("    def _"):
                name = line.strip()
                if any(k in name for k in ("search", "identifier", "batch", "snapshot", "full_text")):
                    print(f"{i}: {name[:180]}")
