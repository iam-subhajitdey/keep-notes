# Keep Clone — a Google Keep-style notes app you host yourself

A modern, responsive note-taking web app with **folders, images, audio/voice
notes, labels, colours, pinning, archive, trash, checklists and reminders**.
Plain HTML/CSS/JavaScript — **no build step, no server code** — so it runs on
any free static hosting (GitHub Pages, Netlify, Vercel, …) and in any modern
mobile or desktop browser.

- **Local-first:** notes, folders and attachment files are stored in your
  browser's IndexedDB. The app works fully offline / before any setup.
- **Google Drive sync (optional):** sign in with your own Google account and
  the app syncs to *your* Drive using *your own* free OAuth Client ID.
  Metadata (notes + folders + attachment records) goes in one
  `Keep Clone backup.json` file; each image/audio attachment is a separate
  Drive file (`keep-clone-attachment-<id>.<ext>`) created by the app.
  The app only requests the least-privilege `drive.file` scope, meaning it
  can only see files it created itself — never the rest of your Drive.

## Files

| File | Purpose |
|---|---|
| `index.html` | Page structure |
| `styles.css` | All styling (light/dark, masonry cards, mobile layout) |
| `app.js` | App logic, IndexedDB storage, Drive sync |
| `config.js` | **Your Google Client ID goes here** |
| `keep-clone-single-file.html` | Everything inlined into one file — drop it on any host as-is |
| `README.md` | This guide |

## Quick local test

```sh
cd keep-clone-app
python3 -m http.server 8000
```

Open <http://localhost:8000>. Create notes, folders, add an image, record a
voice note. (Opening `index.html` directly as a `file://` page mostly works,
but microphone recording and Google sign-in need `http://localhost` or HTTPS.)

---

## Deploy it (free hosting)

### Option A — GitHub Pages (recommended)

1. Create a free account at <https://github.com> if you don't have one.
2. Create a new **public** repository, e.g. `keep-clone`.
3. Upload the app files to the repository root: `index.html`, `styles.css`,
   `app.js`, `config.js` (or just upload `keep-clone-single-file.html` and
   rename it to `index.html`). You can drag-and-drop files in the GitHub web
   UI via **Add file → Upload files**.
4. In the repository, go to **Settings → Pages**.
5. Under **Build and deployment**, choose **Deploy from a branch**, branch
   `main`, folder `/ (root)`, and save.
6. After a minute your app is live at
   `https://<your-username>.github.io/keep-clone/`.
7. Every time you push/upload changed files, the site updates automatically.

> Note: a public repository means anyone can see the code (including your
> Client ID — that's fine, a Client ID is not a secret). Your notes are
> **not** in the repository; they live in your browser and your Drive.

### Option B — Netlify (drag and drop)

1. Go to <https://app.netlify.com/drop> and sign up (free).
2. Drag the `keep-clone-app` folder onto the page.
3. Netlify gives you a URL like `https://random-name-123.netlify.app`.
   You can rename it under **Site settings → Change site name**.

### Option C — Vercel

1. Sign up at <https://vercel.com> (free Hobby plan).
2. **Add New → Project**, import the GitHub repository (or use the Vercel CLI:
   `npx vercel` inside the app folder).
3. No build settings needed — it's a static site. Deploy.

### Option D — Any other static host

Upload the files to any web space that serves static files over HTTPS
(Cloudflare Pages, Firebase Hosting, your own server, …). No server-side
code, database, or rewrites are required.

---

## Enable Google Drive sync

You need your own (free) Google OAuth **Web Client ID**. This takes a few
minutes and only has to be done once.

1. Go to the [Google Cloud Console](https://console.cloud.google.com/) and
   create a project (any name, e.g. `Keep Clone`).
2. **APIs & Services → Library** → search **Google Drive API** → **Enable**.
3. **APIs & Services → OAuth consent screen**:
   - User type: **External** → Create.
   - App name: `Keep Clone`; add your email where asked; save through the steps.
   - Under **Test users**, add your own Google email address.
     (While the app is in "Testing" status, only test users can sign in —
     that's fine for personal use, and avoids Google's verification process.)
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**.
   - **Authorized JavaScript origins** — add every address where you'll open
     the app, for example:
     - `http://localhost:8000` (local testing)
     - `https://<your-username>.github.io` (GitHub Pages — origin only,
       no path)
     - your Netlify/Vercel domain if you use those instead
   - Create, then copy the **Client ID**
     (`…apps.googleusercontent.com`). Ignore the client secret — this app
     never uses it, and you must never put it in the code.
5. Open `config.js` and replace the placeholder:

   ```js
   googleClientId: "123456789012-abcdefghijklmnopqrstuvwxyz123456.apps.googleusercontent.com",
   ```

   If you use the single-file version, edit the same line inside
   `keep-clone-single-file.html` (search for `YOUR_GOOGLE_OAUTH_WEB_CLIENT_ID`).
6. Re-upload the changed file(s) to your host.
7. Open the app, tap **Sign in with Google**, approve access, and the first
   sync creates `Keep Clone backup.json` plus attachment files in your Drive.
   After that, edits auto-sync a few seconds after you make them; **Sync now**
   forces an immediate sync.

### How sync works

- On sync, the app downloads the metadata backup, merges it with what's on
  this device (**newer edit wins**, per note/folder/attachment; permanent
  deletions propagate via tombstones), downloads any attachment files it's
  missing, uploads new attachments, deletes Drive files for attachments you
  permanently deleted, then uploads the merged metadata.
- Open the app on your phone and desktop, sign in on both, and your notes,
  folders, images and audio follow you.
- If the same note is edited on two devices before either syncs, the most
  recent edit wins. There is no real-time collaboration.
- Signing out never deletes local notes.

## Features & limits

- **Folders:** create, rename, delete (notes move to *Unfiled*, never deleted),
  assign/move notes from the editor, folder filters with counts on desktop
  and mobile. Folders sync via Drive.
- **Images:** add via picker, drag-and-drop, or paste. Large images are
  resized (max 1600px) and compressed in the browser before storing.
  Input limit 25 MB per image.
- **Audio:** add audio files (up to 50 MB) or record voice notes with the
  microphone button (needs HTTPS or localhost and a browser with
  `MediaRecorder` — Chrome/Edge/Firefox/Safari 14.1+). Playback works on
  cards and in the editor.
- **Reminders:** date/time per note, shown on the card (red when overdue).
  If you allow browser notifications, you'll be notified while the app is
  open in a tab. There are no push notifications when the app is closed —
  that would need a server.
- **Storage:** everything is in IndexedDB on each device. Browsers can evict
  site data under storage pressure, so set up Drive sync for anything
  important, and don't clear site data before your first sync.
- **Privacy:** no analytics, no third-party requests except Google sign-in /
  Drive when you use sync. Notes are not encrypted beyond Google's own
  storage encryption — anyone with access to your Google account or your
  unlocked browser profile can read them.

## Troubleshooting

- **"Error 400: redirect_uri_mismatch" / origin errors** — the address in
  your browser isn't in **Authorized JavaScript origins**. Add the exact
  origin (scheme + host + port, no path, no trailing slash) and wait a few
  minutes for Google to apply it.
- **"Access blocked: app not verified" / can't sign in** — add your Google
  email under **OAuth consent screen → Test users**, or publish the consent
  screen (publishing with only the `drive.file` scope usually doesn't need
  full verification).
- **Sign-in popup blocked/closed** — allow popups for the site and try again.
- **Microphone doesn't work** — recording requires HTTPS (or localhost) and
  microphone permission. On GitHub Pages/Netlify/Vercel you're on HTTPS
  automatically.
- **Sync says session expired** — Google tokens last about an hour; tap
  **Sign in again**. Your local notes are untouched.
- **Attachment shows "sync to download"** — that attachment was added on
  another device; sign in and tap **Sync now** to fetch it.
- **Changed `config.js` but nothing changed** — hard-refresh (Ctrl/Cmd+Shift+R)
  and make sure you re-uploaded the file to your host.

## Licence / credits

Built for personal use. Not affiliated with Google; "Google Keep" is a
trademark of Google LLC. This is an independent, Keep-*style* app.
