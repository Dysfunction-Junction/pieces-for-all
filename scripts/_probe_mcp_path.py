import os
root = r"C:\Users\micha\AppData\Roaming\Python\Python314\site-packages\pieces\_vendor\pieces_os_client\api"
for fn in os.listdir(root):
    if "model_context" in fn or "mcp" in fn:
        print(fn)
        text = open(os.path.join(root, fn), encoding="utf-8", errors="replace").read()
        for i, line in enumerate(text.splitlines(), 1):
            if "resource_path" in line and "def _" not in line:
                if "resource_path =" in line:
                    print(i, line.strip()[:160])
