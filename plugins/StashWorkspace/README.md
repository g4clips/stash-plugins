# StashWorkspace

One workspace for finding and applying scene metadata.

- **Workspace** button on a scene page: that scene, or — for a group's
  original (group has a data18.com/movies/ URL, or the scene sits at index 99)
  — the group's virtual scenes, without leaving the page: create them from
  Data18's scene list, pick one, apply, **Complete Scene**, next.
- **Workspace** button on the Scenes page: every scene on the page in turn.
- **Apply** (`panel.js`): Compare & Apply with TagChips tag groups/fields,
  studio/performer pickers, paste-last, Visage identify, Mark Organized and
  zzz-upload (always ticked when nothing came from a stash-box). A
  likely-duplicate check runs first.
- **Virtual scenes** (`virtual.js`): clicking a virtual scene's empty player
  opens the original at its start.

## Sources are plugins
Install the sources you want; the workspace finds them at runtime:

| Plugin | Sources |
|---|---|
| StashWorkspace - Data18 | Data18 movies (scene list + time ranges) and scenes |
| StashWorkspace - Stash-box | every stash-box set up in Stash (StashDB, ThePornDB, ...) |
| StashWorkspace - Store Sites | iWantClips, ManyVids, Clips4Sale, goddesssnow (+ Known Stores tab) |

A new source is a new plugin: copy `wsource.py` from any of them, write a
module with `ID`, `LABEL`, `ROLE` (`group` / `box` / `store`),
`available(ctx)` and `search(ctx, query)` (optional `scrape`, `group_info`),
call `wsource.run("<PluginId>", [module])`, and add the four
`Workspace ...` tasks (`wsource.tasks_yml()`). No change to this plugin.

Replaces SuperScrape, Data18StashDB, TaggingWorkspace and Marker Scenes.
Python: `requests`, `beautifulsoup4`. Optional: TagChips (tag groups/fields).
