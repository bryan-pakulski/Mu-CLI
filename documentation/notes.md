# Notes

**Notes** in the GUI holds your own documentation: Markdown notes and mind maps.
Files live in `~/.mucli/notes/` (`$MUCLI_HOME/notes/`).

## Write

Notes open as a page you edit directly. **Markdown** shows the source.

- Type `/` for blocks: headings, lists, checklists, tables, quotes, callouts and code.
- Type `[[` to link a note. A note lists the notes that link to it.
- Drag the grip beside a block to move it.
- Changes save automatically. Blocks you didn't edit keep their Markdown as written.
- **Tidy**, in the Markdown view, rewrites the whole page in one style. It only runs when you click it.
- A `> [!note]`, `[!tip]`, `[!warning]` or `[!danger]` quote is drawn as a callout.

## Folders

Folders nest, and the list shows them as a tree.

- **New note**, mind map and folder buttons sit above the list.
- The **⋯** menu on a note copies its reference, archives it or deletes it. On a folder it adds
  a note, mind map or subfolder inside it, renames it, archives it or deletes it.
- Archiving a folder archives every note in it. Deleting a folder deletes every note in it.
- **Archive**, under the list, holds notes you keep but don't work with. They're left out of the
  list, search, links and agents' tools. Their history, comments and files stay. Restore or delete
  them there.
- The panel button in the page header hides the list, so the note gets the full width.
- Drag a note or folder onto a folder to move it. You can also type a path as the name: `infra/Deploy`.
- Moving or renaming a folder updates the links to its notes.

## Comments and history

- **Comments** holds notes about a page without changing it. Select text first to quote it.
  You can reply, resolve and delete.
- **History** lists earlier versions with who made them and what changed. **Restore** adds the
  old text back as a new version.
- Your saves within 5 minutes share one version. Each approved agent draft gets its own.
- The last 100 versions are kept. Deleting a note also deletes its comments and history.

## Images and files

Drop or paste a file onto a page or whiteboard, or use **Media**. Drag its corner to resize.

- Images, video, audio and PDF show in place. Other files download.
- Files are stored in `~/.mucli/notes/.media/`, up to 4 GB each. Deleting a note keeps its files.
- A resized image is saved as `![name|480](...)`.
- An `Uploading name…` link holds the file's place until the upload ends. The header shows progress.
  You can switch notes meanwhile, but keep the Notes page open.
- Agents can list any file, but can't open one over 50 MB.
- **Clean up files**, under the list, deletes files that no note, archived note or pending draft shows. It skips
  uploads from the last 10 minutes and marks files that an older version still needs.

## Whiteboard

**New mind map** opens an infinite board, saved as a `.canvas` file in
[JSON Canvas](https://jsoncanvas.org) format.

- Double-click to add or edit a card. **Tab** adds a connected card.
- Drag the background to pan. Scroll pans too; **Ctrl**+scroll zooms.
- **Shift**-drag selects several cards.
- Drag a card's dot to connect it, and its corner to resize it.
- Drag a note from the list, or drop files, to add them as cards.
- **Frame** groups cards. Undo and redo are in the toolbar.

## Share with agents

Type `@` in the chat box, a new job's description or a job's message box. The list starts at the top level. Pick a folder to open it, then pick a note.
Typing after `@` searches.
You can also copy a note's reference and paste it there. Both give `@[[name]]`.

The note's content is attached to that message:

- It is a copy taken when you send. Later edits don't change it.
- A mind map is sent as its cards and their connections.
- Each note is cut at 20,000 characters, and each message at 60,000 in total.
- Plain `[[name]]` links are not followed.

## Agents and notes

Agents in chat, workspace and orchestration sessions can use your notes without an `@`. What they read is sent to the model provider, so keep secrets out of notes.

- `notes_search` and `notes_read` find and read notes and mind maps.
- `notes_files` lists the files in notes and fetches one, several or all. Images and PDFs are
  shown to the model, 8 per call; the agent pages through the rest.
- `notes_history` reads earlier versions.
- `notes_comment` reads and adds comments. It needs no approval; only you resolve or delete them.
- `notes_draft` proposes a new note or mind map, or a new version of one.

Agents write a mind map as a nested list, and Notes lays out the cards. When they update a
map, cards that stay under the same parent keep their position, size and colour.
You review the draft as a list.

A draft changes nothing until you approve it. It waits under **Waiting for you** in Notes,
where you can see the changes, then **Approve** or **Discard** it. If you edited the note
after the draft was written, approval is refused. Plan mode can't draft.

Container sessions and Work jobs can't see your notes folder. Use `@` there.

## Changing the editor

The editor source is `scripts/notes_editor/editor.js`. Rebuild the bundled file with
`cd scripts/notes_editor && npm install && npm run build`.

## Android app

- The **Notes** tab shows this server's Notes page inside the app, so the editor, whiteboard,
  history and comments are the same as on the web. It follows the app's theme.
- The app signs the page in with its pairing token (`/api/devices/app-session`), which sets the
  paired-device cookie.
- Typing `@` in chat, a new job's description or a job message opens a native note picker.
- Notes needs a connection to the server. There is no offline copy.
