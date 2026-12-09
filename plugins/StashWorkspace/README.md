# StashWorkspace

One workspace for finding and applying scene metadata from many sources.

- **Workspace** button on a scene page: works on that scene, or — when the
  scene is a group's original (its group has a data18.com/movies/ URL, or it
  sits at index 99) — on the group's virtual scenes, without leaving the page.
- **Workspace** button on the Scenes page: every scene on the page, one after
  another (replaces TaggingWorkspace).
- **Sources** (`sources/`): Data18 (movies and scenes), StashDB and ThePornDB
  (any stash-box set up in Stash; a file's phash is tried first), and store
  sites — iWantClips, ManyVids, Clips4Sale, goddesssnow (`storekit.py`, moved
  from SuperScrape; known stores and catalog caches stay in SuperScrape's
  settings, shared). Stores are searched automatically only when the filename
  or a performer has a known store; their Search button also checks the store
  directories, or takes a pasted store/clip URL. A likely-duplicate check runs
  before applying. Each returns the same record shape; the
  picked results are combined and sent to SuperScrape's Compare & Apply
  screen (TagChips, tag groups, studio/performer pickers, Mark Organized,
  zzz-upload — pre-ticked when nothing came from StashDB).
- **Complete Scene** marks a scene done (`workspace_complete` custom field)
  and moves to the next one.

Virtual scenes are created the same way as the Marker Scenes plugin
(zzz-virtual marker + fileless scene linking to `?t=`), so its player
redirect keeps working.

## Adding a source
Add a module to `sources/` with `ID`, `LABEL`, `available(ctx)` and
`search(ctx, query)` returning records (see `core.py`), and list it in
`sources/__init__.py`.

Requires SuperScrape (0.26.0+). Python: `requests`, `beautifulsoup4`.
