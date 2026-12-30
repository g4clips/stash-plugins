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

## Set up movie
For a scene with a file and no group, the Start page offers **🎞 Set up movie**.
An inbox file with no group always opens on the Start page.

1. **Find it.** The title is cleaned from the file name (tags, dots, quality
   tokens dropped; `Vol. 5` / `v5` / `Part 5` / trailing ` 5` → `#5`) and
   searched on Data18's live search (`#` stripped for the search) and on AEBN's
   search, in one list. When a Data18 and an AEBN match have the same volume
   number (none = 1) and titles that match at 0.90 without it, the group keeps
   both URLs and Data18 fills its fields; if their dates are in different years
   or their lengths are over 5 minutes apart they aren't merged (a note says
   why). When no
   result scores 0.75, ThePornDB is searched too (needs the
   *ThePornDB API key* setting). Or paste a `data18.com/movies/` or
   `straight.aebn.com/straight/movies/` address. AEBN goes through the proxy setting.
   Existing groups that match (same URL, or name ≥ 0.90) are listed first with
   **Add this scene to it**.
2. **Pick and check, on the same page.** Click a thumbnail to see the whole cover;
   click a match (the best one is picked for you) and it's scraped below: name (editable), date, length,
   studio (only matched to an existing studio, never created), synopsis,
   covers, and the folder the file will go to, `<movies>/<Title> (<Year>)`.
   No year → you type one for the folder.
3. **Create group and set up scene.** The group gets name, URL, synopsis,
   date, duration, front and back cover, studio; the scene goes in it at scene
   index 99 with title, date, details, URL and studio. Then the workspace
   continues: rename to `#N` if needed, then Virtual Scenes. Nothing moves
   until Complete Scene.

Ported from the user's `data18_batch_import.py` / `evil-angel-scrape-group.py`
(not in the repo). Evil Angel isn't supported here yet.

## Rename the movie file
Movie files end in `#<number>` (for example `Heatwave #2.mp4`). When a movie's
full file (the scene with scene index 99 in the group) ends in a plain number
(`Title 2`, `Title v2`), the workspace opens on its own **Rename the movie file** screen (even for a
group, and even with the Start page switched off),
pre-filled with the cleaned name: `Title 2` and `Title v2` become `Title #2`;
a trailing year (`Title 2019`) is left alone. The name is editable. The file
is renamed where it is with Stash's own move (same folder, so no copy): it
stays the same file on the same scene, and Stash refuses if the name is taken.
Not offered while the file is being moved.

## Move from inbox to library
**Recent folders:** for a scene that isn't a movie, the picker shows the last 5
folders you picked as one-click shortcuts (plugin setting `recentMoveFolders`).

**Before Review:** after Apply, a scene whose own file is in the inbox asks
where the file goes (or Leave in inbox). Nothing moves yet; Review shows the
folder in a **File** row (with Change folder…), and Complete Scene queues the
move to it without asking again. The choice is the scene custom field
`workspace_move_to` ("inbox" = leave it), cleared once the move is queued.

You can also move a file before completing the scene: **Move it to the
library…** on the Start page, or **📁 Move file…** on the Review screen, opens
the same folder picker (same safe copy, verify, scan, swap, delete).

When you complete a scene whose file is in the inbox (`/inbox`), the
workspace asks where it goes: a folder browser under `/data` with New
folder, pre-filled with `/data/movies/<Title> (<Year>)` for a movie.
"Leave in inbox" is always an option. For a movie split into virtual
scenes, the movie's file is offered once every scene is complete.

The move runs in a background worker on the Stash server (`mover.py`), one
file at a time, and keeps going if you leave the page: copy to
`<name>.swmove.part`, fsync, check size and checksum, link into place
(never overwriting), scan that path, check Stash added it as a second file
on the same scene, make it the primary file, then `deleteFiles` the inbox
file. Any failure keeps the inbox file and shows the error with Retry; a
move cut short by a Stash restart shows as interrupted. Progress shows on
the "Moves" button in the panel's bottom bar. `moveFiles` is never used for
this, and the database is never edited directly.

## Sources are plugins
Install the sources you want; the workspace finds them at runtime:

| Plugin | Sources |
|---|---|
| StashWorkspace - Data18 | Data18 movies (scene list + time ranges) and scenes |
| StashWorkspace - AEBN | AEBN movies (scene lengths, performers, sex acts, positions, settings, screenshot) and scenes |
| StashWorkspace - Stash-box | every stash-box set up in Stash (StashDB, ThePornDB, ...) |
| StashWorkspace - Store Sites | iWantClips, ManyVids, Clips4Sale, goddesssnow (+ Known Stores tab) |

A new source is a new plugin: copy `wsource.py` from any of them, write a
module with `ID`, `LABEL`, `ROLE` (`group` / `box` / `store`),
`available(ctx)` and `search(ctx, query)` (optional `scrape`, `group_info`),
call `wsource.run("<PluginId>", [module])`, and add the four
`Workspace ...` tasks (`wsource.tasks_yml()`). No change to this plugin.

Replaces SuperScrape, Data18StashDB, TaggingWorkspace and Marker Scenes.
Python: `requests`, `beautifulsoup4`. Optional: TagChips (tag groups/fields).


## Duplicates of a single scene
When a single scene (not a movie's virtual scene) matches an existing one, the
duplicate card offers: **Copy tags to current**, **Copy tags to current and
delete duplicate** (optionally its file), **Merge duplicate into current**
(Stash's merge: files, tags and history move to the current scene; no file is
deleted) and **Use the duplicate instead** (the current scene's tags go onto
the duplicate, the current scene is deleted, optionally its file, and you carry
on with the duplicate). Each asks for confirmation first.


## Re-scrape a movie (Start page)
A scene that's already in a group gets **🎞 Movie → Re-scrape “<group>”** on
the Start page (the movie's own group, scene index 99, first). Search Data18
and AEBN (pre-filled with the group's name) or paste a URL, pick a match, and a
comparison shows the group now next to the new record: name, date, length,
director, studio, synopsis, front and back cover, URLs, plus the movie scene's
date, details, studio and URLs. Rows where the current value is empty are
ticked; tick anything else to replace it. URLs: the new Data18/AEBN links go
first (the workspace reads the first one), existing links stay below.
Studios are never created.

## Age at release (summary)
On the summary page each performer with a birthdate shows
"Name (Age at Release: N)", worked out from the scene's date. No birthdate or
no scene date: just the name.
