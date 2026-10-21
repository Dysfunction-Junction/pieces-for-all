import os

root = r"C:\Users\micha\AppData\Roaming\Python\Python314\site-packages\pieces\_vendor\pieces_os_client\models"
for name in os.listdir(root):
    low = name.lower()
    if "search_input" in low or low.startswith("searched_") or "batch" in low and "workstream" in low:
        print(name)
