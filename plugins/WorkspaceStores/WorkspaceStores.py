#!/usr/bin/env python3
"""Workspace: Store Sites -- iWantClips, ManyVids, Clips4Sale and goddesssnow
as a StashWorkspace source, with SuperScrape's adapters (storekit.py)."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import stores  # noqa: E402
import wsource  # noqa: E402

if __name__ == "__main__":
    wsource.run("WorkspaceStores", [stores])
