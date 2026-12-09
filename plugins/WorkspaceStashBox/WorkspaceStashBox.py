#!/usr/bin/env python3
"""Workspace: Stash-box -- every stash-box set up in Stash as a StashWorkspace source."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import stashbox  # noqa: E402
import wsource  # noqa: E402

if __name__ == "__main__":
    wsource.run("WorkspaceStashBox", stashbox.sources)
