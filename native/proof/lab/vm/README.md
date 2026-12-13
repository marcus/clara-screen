# macOS foreground calibration

Run on an Apple silicon Mac with Tart, Swift and Vision, and a Python environment
with vncdotool 1.4.2. Use an absolute TART_HOME containing the stopped,
dedicated `clara-screen-lab` base. The expected English guest already logs in
to Finder, shows mounted volumes, and opens plain text in TextEdit. Use only a
disposable lab environment with synthetic data. No guest agent or SSH is needed.

From this directory, with the Python environment active and TART_HOME set, run

```sh
python -B -m unittest -v
python -B run.py --run
```

Only the second command boots VMs. Give it exclusive use of the lab and a
temporary directory on a volume with free space. Each invocation runs two
sequential disposable clones, never the base. Tart uses host-only networking,
headless graphics, and no shared clipboard, audio or USB accessories.
The only share is a newly created temporary exchange. Display connection
details, frames and recognized text stay in memory. The input adapter uses
the foreground virtual display. **Clara Screen remains untested.**

The JSON result records the stage reached, successful checks, app observations,
elapsed time and cleanup per clone. Exit 0 requires both trials and cleanup,
1 indicates failure, and 2 indicates missing or invalid opt-in. An unknown app
means it was not confirmed through this workflow. It says nothing about whether
the app is installed. Treat missing observations as incomplete. If interrupted
externally, verify the named trial clones are gone before another run.

Finder must reveal a previously unseen folder and then its document. TextEdit
must display the seed, then display the replacement. The host compares the
exact bytes after Save and again after shutdown. A fresh VM reopens the same
file and must show the new contents. This avoids relying on editor memory or
answering the shared volume version-history warning on manual close. The
reader uses English OCR and stops on recognized prompt language. It cannot
guarantee detection of every dialog. No actions dismiss dialogs or grant access.

`guest.py` owns the lifecycle. `Display` handles observation, opening an
observed item, replacement and save. A future actor can replace those actions
while retaining the independent file and frame checks. This is a fixed
calibration workload. Repetition measures consistency on these two apps only.
