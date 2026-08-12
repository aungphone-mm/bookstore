# 📚 LibreReads

A clean, modern, fully client-side ebook browser for the public domain. Search ~76,000 free books from Project Gutenberg, view full metadata, and download in EPUB, Kindle/MOBI, plain text, or read online — with **no backend, no database, and no API key**.

Built to be dropped straight onto GitHub Pages.

---

## ✨ Features

| | |
|---|---|
| 🔍 **Debounced live search** | Search by title or author, 400 ms debounce, with abort-on-newer-request so a slow response can never overwrite a newer one |
| 🏷️ **Topic quick filters** | Fiction, History, Science, Poetry, Mystery, Adventure, Philosophy, Children, Romance, Horror — composable with search |
| 🌗 **Light / dark mode** | Persisted to `localStorage`, falls back to the OS preference, applied before first paint (no white flash) |
| 🖼️ **Responsive grid** | 1 column on mobile → 2 → 3 → 4 on desktop |
| 📖 **Detail modal** | Full summary (clamped behind a *Show more* toggle), languages, download count, topics, bookshelves, author dates, and every available download format |
| ⬇️ **Smart format detection** | Only shows buttons for formats the API actually returns; charset-suffixed MIME keys and `.zip` variants handled correctly |
| ⏭️ **Load more** | Follows the API's own `next` URL, resetting cleanly on every new query |
| 💀 **Loading skeletons** | Shimmering placeholders while the first page fetches |
| 🫙 **Empty & error states** | Distinct UI for "no matches" vs. "network failed", each with a recovery action |
| 🔔 **Toasts** | Confirmation feedback on every download / read click |

---

## 🛠️ Tech stack

- **HTML5** — semantic, single page
- **Vanilla ES6+ JavaScript** — no framework, no bundler, no `node_modules`
- **Tailwind CSS** via the Play CDN, plus a hand-written `styles.css` for keyframes, chips and transitions
- **[Gutendex API](https://gutendex.com)** — free, no key, CORS-enabled (`access-control-allow-origin: *`)

---

## 📁 Structure

```
.
├── index.html    # Markup, Tailwind config, pre-paint theme bootstrap
├── styles.css    # Skeleton shimmer, topic chips, modal + toast transitions
├── app.js        # API layer, state, rendering, modal, toasts, theme
├── .nojekyll     # Tells GitHub Pages to serve files as-is
└── README.md
```

---

## ▶️ Running locally

Because the app fetches over HTTPS, open it through a local server rather than double-clicking `index.html`:

```bash
# Python (bundled on macOS/Linux, installable on Windows)
python -m http.server 8080

# or Node
npx serve .
```

Then visit <http://localhost:8080>.

---

## 🚀 Deploying to GitHub Pages

1. **Create a repository** on GitHub (e.g. `librereads`).

2. **Push these files to `main`:**

   ```bash
   git init
   git add .
   git commit -m "LibreReads: client-side public-domain ebook browser"
   git branch -M main
   git remote add origin https://github.com/<your-username>/librereads.git
   git push -u origin main
   ```

3. **Enable Pages:** repository → **Settings** → **Pages** → under *Build and deployment* set
   - **Source:** `Deploy from a branch`
   - **Branch:** `main` · folder `/ (root)`
   - Click **Save**.

4. Wait ~60 seconds. Your app is live at:

   ```
   https://<your-username>.github.io/librereads/
   ```

No build step, no Actions workflow, no environment variables required.

> **Tip:** to serve it at `https://<your-username>.github.io/` (the root domain), name the repository exactly `<your-username>.github.io`.

---

## 🧩 How the tricky parts work

**Format detection.** Gutendex's `formats` object uses keys like `text/plain; charset=us-ascii`, `text/plain; charset=utf-8`, and `text/html`. An exact lookup on `"text/plain"` misses most books, so `pickFormat()` matches by **MIME prefix** and skips `.zip` variants that can't open in a browser:

```js
function pickFormat(formats, mimePrefix) {
  const key = Object.keys(formats).find(
    (k) => k.startsWith(mimePrefix) && !formats[k].endsWith('.zip')
  );
  return key ? formats[key] : null;
}
```

**Stale responses.** Typing quickly fires overlapping requests. Each new fetch aborts the previous `AbortController` *and* bumps a monotonic `requestId` that's re-checked before rendering — so a late response for `"to"` can never overwrite the results for `"tolstoy"`.

**Pagination.** `state.next` stores the absolute URL Gutendex returns, which already carries `search` and `topic`. It's reset to `null` on every new query, so page 2 of one search can never append to page 1 of another.

**Hung requests.** Gutendex sits behind Cloudflare and a request can occasionally hang forever. Every fetch carries a 15 s timeout that aborts it and re-enables the UI, so a stall is always recoverable. A failed *first* page shows the full error state; a failed *"Load more"* only raises a toast and keeps the books already on screen.

**Cover fallback.** Missing or rate-limited covers fall back to an inline SVG data URI — never another remote URL, which could fail for the same reason. `onerror` is cleared inside the handler so a failure can't loop.

---

## 📄 Licence & credits

App code: MIT. Book content: public domain, courtesy of [Project Gutenberg](https://www.gutenberg.org). Metadata API: [Gutendex](https://github.com/garethbjohnson/gutendex).
