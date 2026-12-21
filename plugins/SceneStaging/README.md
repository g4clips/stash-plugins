# Scene Staging

Copies the scene you are tagging from the (slow) array to a local SSD, plays it
from there, then deletes the copy. Stash's database and file paths never change:
the original is only read, and the player's video source is swapped in the
browser.

## One-time setup
1. Map an SSD folder into the Stash container (e.g. `/mnt/user/appdata/stash/staging:/staging`).
2. In Stash's `config.yml`, then restart Stash:
   ```yaml
   custom_served_folders:
     /staging: /staging
   ```
3. Plugin settings: tick **Enabled**. Defaults: dir `/staging`, URL `/custom/staging`.

## Use
On scene pages a small status badge is fixed to the bottom-left of the browser
window. It reads *Streaming from array*, *Queued*, *Copying NN%* or *Local
(SSD)*, with a button next to it (Stage to SSD / Cancel / Unstage / Retry).
Playback position is kept when the source swaps, and any problem falls back to
the normal stream. Leaving a scene deletes its copy. **Clean Staging** runs at
plugin load and on every scene navigation; it removes staged copies of other
scenes, partial copies and stale status files.

The plugin only deletes files whose names match `<scene id>.<ext>`,
`<scene id>.<ext>.part` or `<scene id>.json` directly inside the staging dir.
Other names there are left alone, but an all-digit name such as `123.mp4` counts
as a staged copy, so use a dedicated folder. At most 2 scenes are staged at once.
`window.SceneStaging` exposes `stage`, `unstage`, `cleanup`, `status` for
StashWorkspace to call later.
