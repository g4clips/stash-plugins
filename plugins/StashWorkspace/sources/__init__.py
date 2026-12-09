"""Source registry. A source is a module with:

    ID      = "data18"            # stable id used by the UI and settings
    LABEL   = "Data18"            # shown in the workspace
    KIND    = "scene" | "group"   # group sources can also list a movie's scenes

    def available(ctx) -> bool                      # e.g. stash-box configured
    def search(ctx, query: dict) -> list[record]    # candidate records
    def group_info(ctx, query: dict) -> dict        # group sources only

`query` is what the workspace knows about the scene so far: title, studio,
performers, urls, the group's urls, scene_index, and anything earlier
sources filled in (for example Data18's performers feed the StashDB search).

To add a source: drop a module in this folder and list it in SOURCES.
"""

from . import data18, stashbox, stores

SOURCES = [data18, *stashbox.SOURCES, stores]


def get(source_id):
    for s in SOURCES:
        if s.ID == source_id:
            return s
    raise RuntimeError(f"Unknown source: {source_id!r}")


def describe(ctx):
    return [{"id": s.ID, "label": s.LABEL, "kind": getattr(s, "KIND", "scene"),
             "available": bool(s.available(ctx))} for s in SOURCES]
