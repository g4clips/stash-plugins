#!/usr/bin/env python3
"""Workspace: AEBN -- AEBN movies and scenes as a StashWorkspace source."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import aebn  # noqa: E402
import wsource  # noqa: E402

if __name__ == "__main__":
    wsource.run("WorkspaceAEBN", [aebn])
