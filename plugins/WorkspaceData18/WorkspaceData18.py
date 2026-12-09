#!/usr/bin/env python3
"""Workspace: Data18 -- Data18 movies and scenes as a StashWorkspace source."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import data18  # noqa: E402
import wsource  # noqa: E402

if __name__ == "__main__":
    wsource.run("WorkspaceData18", [data18])
