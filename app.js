/* ══════════════════════════════════════════════════════════════════════
   LibreReads — client-side ebook browser
   ----------------------------------------------------------------------
   100% static. No build step, no backend, no API key.
   Data source: Gutendex (https://gutendex.com) — a free JSON API over the
   Project Gutenberg catalogue.

   Architecture
     1. CONFIG + tiny DOM helpers
     2. State
     3. Gutendex API layer (URL building, aborting, format picking)
     4. Rendering (skeletons, grid, cards, empty/error states)
     5. Book detail modal
     6. Toasts
     7. Theme toggle
     8. Event wiring + boot
   ══════════════════════════════════════════════════════════════════════ */

'use strict';

/* ══════════════ 1. CONFIG & HELPERS ══════════════ */

const API_BASE = 'https://gutendex.com/books';
const SEARCH_DEBOUNCE_MS = 400;
const SKELETON_COUNT = 12;
// Gutendex regularly takes 8–12s on uncached queries and degrades further when
// it throttles a busy IP, so this only needs to catch a genuinely hung request
// — not a merely slow one. An earlier 15s value tripped on healthy responses.
const REQUEST_TIMEOUT_MS = 45000;
const THEME_KEY = 'librereads-theme';

/** Shorthand for document.getElementById. */
const $ = (id) => document.getElementById(id);

/**
 * Escape a string for safe interpolation into an HTML template literal.
 * Every value below comes from a third-party API, so it all goes through here.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Trailing-edge debounce — waits until the user stops typing. */
function debounce(fn, wait) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

/** 1234567 → "1,234,567" */
const formatNumber = (n) => Number(n || 0).toLocaleString('en-US');

/**
 * Inline SVG placeholder used when a cover is missing or fails to load.
 * Deliberately a data: URI — an external placeholder service could fail for
 * exactly the same reason the real cover did (rate limiting, offline).
 */
const COVER_FALLBACK =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 450">
      <rect width="300" height="450" fill="#e7e5e4"/>
      <rect x="26" y="26" width="248" height="398" fill="none" stroke="#a8a29e" stroke-width="2"/>
      <g fill="#a8a29e">
        <rect x="112" y="176" width="76" height="58" rx="4"/>
        <rect x="120" y="164" width="60" height="10" rx="3"/>
      </g>
      <text x="150" y="278" font-family="Georgia, serif" font-size="17"
            fill="#78716c" text-anchor="middle">No cover</text>
    </svg>
  `);

/* ══════════════ 2. STATE ══════════════ */

const state = {
  query: '',        // current search text
  topic: '',        // current topic filter ('' = all)
  books: [],        // accumulated results across "Load more" pages
  next: null,       // absolute URL of the next page, straight from the API
  count: 0,         // total matches reported by Gutendex
  loading: false,   // a request is in flight
  requestId: 0,     // monotonic token — guards against stale responses
  searchNote: null, // e.g. "Showing results for “burma”…" after a rewrite
};

/**
 * Cache of book id → raw API object, so opening the modal never needs
 * a second network round-trip.
 */
const bookCache = new Map();

/** In-flight request, aborted whenever a newer one starts. */
let controller = null;

/**
 * Response cache, keyed by request URL and living for the page session.
 *
 * Gutendex is slow (8–12s typical, far worse when it throttles), so without
 * this, stepping back to a topic you already viewed costs another full wait.
 * The catalogue is static public-domain metadata, so there is nothing to go
 * stale within a session.
 */
const responseCache = new Map();

/* ══════════════ 3. API LAYER ══════════════ */

/**
 * Modern place names → the historical spelling the catalogue actually uses.
 *
 * Project Gutenberg is almost entirely pre-1929 works, so a search for
 * "Myanmar" (renamed 1989) finds nothing while "Burma" finds 20+ books.
 * Same story for Thailand/Siam, Istanbul/Constantinople and friends.
 *
 * Every pair below was checked against the live API: the modern name returns
 * 0 results and the historical one returns real matches. Deliberately NOT
 * included:
 *   • yangon → rangoon  — both return 0, so the rewrite buys nothing
 *   • bagan  → pagan    — "pagan" is an ordinary English word; it returns 34
 *                         books about heathenism, not the Burmese city
 *   • iran   → persia   — "iran" already returns results on its own
 */
const PLACE_SYNONYMS = [
  { modern: 'myanmar', historical: 'burma', note: 'Burma was renamed Myanmar in 1989' },
  { modern: 'ayeyarwady', historical: 'irrawaddy', note: 'the river is spelled Irrawaddy in these texts' },
  { modern: 'thailand', historical: 'siam', note: 'Siam was renamed Thailand in 1939' },
  { modern: 'sri lanka', historical: 'ceylon', note: 'Ceylon was renamed Sri Lanka in 1972' },
  { modern: 'istanbul', historical: 'constantinople', note: 'renamed Istanbul in 1930' },
  { modern: 'beijing', historical: 'peking', note: 'romanised as Peking in these texts' },
  { modern: 'mumbai', historical: 'bombay', note: 'Bombay was renamed Mumbai in 1995' },
  { modern: 'kolkata', historical: 'calcutta', note: 'Calcutta was renamed Kolkata in 2001' },
  { modern: 'chennai', historical: 'madras', note: 'Madras was renamed Chennai in 1996' },
];

/**
 * Rewrite modern place names in a query to the spelling the catalogue uses.
 * Substitutes rather than adds: Gutendex requires *every* search term to
 * match, so appending the historical name alongside the modern one would
 * guarantee zero results.
 *
 * @returns {{ query: string, note: string|null }}
 */
function expandQuery(query) {
  let out = query;
  let note = null;

  for (const { modern, historical, note: why } of PLACE_SYNONYMS) {
    // \b won't do here — "sri lanka" contains a space. Match on word
    // boundaries built from the surrounding characters instead.
    const pattern = new RegExp(`(^|[^a-z])${modern}($|[^a-z])`, 'i');
    if (!pattern.test(out)) continue;

    out = out.replace(new RegExp(`(^|[^a-z])${modern}($|[^a-z])`, 'gi'),
      (_, before, after) => `${before}${historical}${after}`);
    // Report the first rewrite only; two in one query is vanishingly rare.
    if (!note) note = `Showing results for “${historical}” — ${why}.`;
  }

  return { query: out, note };
}

/**
 * Build a Gutendex query URL.
 *   ?search= matches author names AND book titles (space-separated terms)
 *   ?topic=  matches subjects AND bookshelves, case-insensitively/partially
 * Both compose, so "shelley" + "poetry" narrows correctly.
 */
function buildUrl() {
  const url = new URL(API_BASE + '/');
  if (state.query) {
    const { query, note } = expandQuery(state.query);
    state.searchNote = note; // surfaced under the results heading
    url.searchParams.set('search', query);
  } else {
    state.searchNote = null;
  }
  if (state.topic) url.searchParams.set('topic', state.topic);
  return url.toString();
}

/**
 * Pull a download URL out of Gutendex's `formats` map by MIME *prefix*.
 *
 * Why prefix and not exact match: the keys carry charset suffixes that vary
 * per book — you'll see "text/plain; charset=utf-8", "text/plain;
 * charset=us-ascii" and bare "text/plain" across the catalogue. An exact
 * lookup on "text/plain" returns undefined for most books and would wrongly
 * hide a format button that actually exists.
 *
 * The .zip exclusion matters too: html and plain-text both have zipped
 * variants that can't be read in a browser tab.
 *
 * @returns {string|null} the URL, or null when the format isn't offered.
 */
function pickFormat(formats, mimePrefix) {
  if (!formats) return null;
  const key = Object.keys(formats).find(
    (k) => k.startsWith(mimePrefix) && !formats[k].endsWith('.zip')
  );
  return key ? formats[key] : null;
}

/** The four download formats surfaced in the modal, in display order. */
const FORMAT_SPECS = [
  {
    prefix: 'text/html',
    label: 'Read Online',
    hint: 'Open in browser',
    icon: '📖',
    primary: true,
  },
  { prefix: 'application/epub+zip', label: 'EPUB', hint: 'eReaders, Apple Books', icon: '⚡' },
  { prefix: 'application/x-mobipocket-ebook', label: 'Kindle', hint: 'MOBI format', icon: '📱' },
  { prefix: 'text/plain', label: 'Plain Text', hint: '.txt file', icon: '📄' },
];

/**
 * Fetch a page of books and merge it into state.
 *
 * @param {object}  opts
 * @param {boolean} opts.append  true = "Load more" (keep existing books)
 */
async function loadBooks({ append = false } = {}) {
  // Cancel whatever is still in flight. Without this, a slow response for
  // "to" can land after a fast one for "tolstoy" and clobber the grid.
  if (controller) controller.abort();
  controller = new AbortController();

  // Second line of defence: only the newest request is allowed to render.
  const myRequest = ++state.requestId;

  // Gutendex sits behind Cloudflare and a request can occasionally hang
  // indefinitely. Without a timeout the UI stays stuck on skeletons (or on a
  // disabled "Loading…" button) with no way back. Abort it ourselves and
  // flag *why*, so the catch below can tell a timeout apart from a supersede.
  const myController = controller;
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    myController.abort();
  }, REQUEST_TIMEOUT_MS);

  // "Load more" continues from the URL the API handed us. Reconstructing
  // ?page=N by hand would drop the search/topic params.
  const url = append && state.next ? state.next : buildUrl();

  state.loading = true;
  hide($('error-state'));
  hide($('empty-state'));

  if (append) {
    setLoadMoreBusy(true);
  } else {
    // Update the heading immediately, not on render — otherwise it keeps
    // announcing the *previous* query for as long as the new one is loading.
    renderHeadline();
    // Fresh query — clear the old results before showing skeletons so the
    // page never mixes results from two different searches.
    state.books = [];
    state.next = null;
    hide($('load-more'));
    renderSkeletons();
  }

  try {
    let data = responseCache.get(url);
    if (!data) {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`Gutendex responded with ${res.status}`);
      data = await res.json();
      responseCache.set(url, data);
    }

    if (myRequest !== state.requestId) return; // a newer request won

    state.books = append ? state.books.concat(data.results) : data.results;
    state.next = data.next;
    state.count = data.count;
    data.results.forEach((b) => bookCache.set(b.id, b));

    // On "Load more", append only the new cards. Re-rendering the whole grid
    // would replay the card-in animation on every card already on screen.
    renderGrid(append ? data.results : null);
  } catch (err) {
    // An abort we caused by starting a newer request is not a failure.
    if (err.name === 'AbortError' && !timedOut) return;
    if (myRequest !== state.requestId) return;

    const message = timedOut ? 'The request timed out' : err.message;

    if (append) {
      // Keep the books already on screen — replacing the whole grid with an
      // error because page 3 failed would throw away pages 1 and 2.
      toast(`Couldn't load more books — ${message}.`, '⚠️');
    } else {
      renderError(message);
    }
  } finally {
    clearTimeout(timeoutId);
    if (myRequest === state.requestId) {
      state.loading = false;
      setLoadMoreBusy(false); // always re-enable, so a stall is recoverable
    }
  }
}

/* ══════════════ 4. RENDERING ══════════════ */

const show = (el) => el && (el.hidden = false);
const hide = (el) => el && (el.hidden = true);

/** Grey shimmering placeholders shown while the first page loads. */
function renderSkeletons() {
  $('book-grid').innerHTML = Array.from({ length: SKELETON_COUNT })
    .map(
      () => `
      <div class="rounded-xl border border-stone-200 dark:border-stone-800 bg-white dark:bg-stone-900 p-3">
        <div class="skeleton aspect-[2/3] w-full rounded-lg"></div>
        <div class="skeleton mt-3 h-4 w-11/12 rounded"></div>
        <div class="skeleton mt-2 h-4 w-2/3 rounded"></div>
        <div class="skeleton mt-3 h-3 w-1/2 rounded"></div>
        <div class="skeleton mt-4 h-9 w-full rounded-lg"></div>
      </div>`
    )
    .join('');
  $('results-count').textContent = 'Searching…';
}

/** "Leo Tolstoy, Jane Austen" — or a fallback when the API has no author. */
function authorLine(book) {
  if (!book.authors || book.authors.length === 0) return 'Unknown author';
  return book.authors.map((a) => tidyAuthorName(a.name)).join(', ');
}

/** Gutenberg stores authors as "Tolstoy, Leo" — flip to natural order. */
function tidyAuthorName(name) {
  const parts = String(name).split(',');
  if (parts.length === 2) return `${parts[1].trim()} ${parts[0].trim()}`;
  return String(name).trim();
}

/**
 * Gutenberg subjects are long LCSH strings like
 *   "Fiction -- Great Britain -- 19th century"
 * Split them on " -- ", drop duplicates and noise, and keep the short bits
 * that actually read like tags.
 */
function tidySubjects(subjects = [], limit = 3) {
  const seen = new Set();
  const tags = [];
  for (const subject of subjects) {
    for (const part of String(subject).split(' -- ')) {
      const tag = part.trim();
      const key = tag.toLowerCase();
      if (!tag || tag.length > 26 || seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
      if (tags.length >= limit) return tags;
    }
  }
  return tags;
}

/** Build one book card. */
function cardTemplate(book) {
  const cover = pickFormat(book.formats, 'image/jpeg') || COVER_FALLBACK;
  const tags = tidySubjects(book.subjects, 2);

  return `
    <article class="book-card group flex flex-col overflow-hidden rounded-xl border border-stone-200 dark:border-stone-800
                    bg-white dark:bg-stone-900 transition hover:-translate-y-0.5 hover:border-amber-500/60 hover:shadow-lg hover:shadow-stone-900/5">

      <!-- Cover: whole area is a click target for the detail view -->
      <button type="button" data-book-id="${book.id}"
              class="js-open block w-full overflow-hidden bg-stone-100 dark:bg-stone-800 text-left">
        <img src="${escapeHtml(cover)}" alt="Cover of ${escapeHtml(book.title)}"
             loading="lazy" decoding="async"
             class="cover-img aspect-[2/3] w-full object-cover"
             onerror="this.onerror=null;this.src='${COVER_FALLBACK}'" />
      </button>

      <div class="flex flex-1 flex-col p-4">
        <h3 class="clamp-2 font-serif text-[15px] font-semibold leading-snug">
          <button type="button" data-book-id="${book.id}" class="js-open text-left hover:text-amber-600 dark:hover:text-amber-500">
            ${escapeHtml(book.title)}
          </button>
        </h3>
        <p class="clamp-2 mt-1 text-[13px] text-stone-500 dark:text-stone-400">${escapeHtml(authorLine(book))}</p>

        <!-- Subject tags -->
        <div class="mt-3 flex flex-wrap gap-1.5">
          ${tags
            .map(
              (t) => `<span class="rounded-md bg-stone-100 dark:bg-stone-800 px-2 py-0.5 text-[11px] font-medium text-stone-600 dark:text-stone-400">${escapeHtml(t)}</span>`
            )
            .join('')}
        </div>

        <!-- Download count + action button pinned to the bottom -->
        <div class="mt-auto pt-4">
          <p class="mb-2.5 flex items-center gap-1.5 text-[11px] text-stone-400 dark:text-stone-500">
            <svg class="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 3v12m0 0 4-4m-4 4-4-4M4 19h16"/>
            </svg>
            ${formatNumber(book.download_count)} downloads
          </p>
          <button type="button" data-book-id="${book.id}"
                  class="js-open w-full rounded-lg bg-stone-900 px-3 py-2.5 text-[13px] font-medium text-white transition
                         hover:bg-stone-700 dark:bg-stone-100 dark:text-stone-900 dark:hover:bg-amber-400">
            Read / Download
          </button>
        </div>
      </div>
    </article>`;
}

/** Results heading, derived from the query/topic currently being requested. */
function renderHeadline() {
  // Prefer the chip's own label ("Myanmar / Burma") over the raw API topic.
  const chip = state.topic
    ? document.querySelector(`.topic-chip[data-topic="${state.topic}"]`)
    : null;
  const topicLabel = chip
    ? chip.textContent.trim()
    : state.topic
      ? state.topic.charAt(0).toUpperCase() + state.topic.slice(1)
      : '';

  // Note about a rewritten place name, when there is one.
  const noteEl = $('search-note');
  noteEl.textContent = state.searchNote || '';
  noteEl.hidden = !state.searchNote;

  if (state.query) {
    $('results-title').textContent =
      `Results for “${state.query}”${topicLabel ? ` · ${topicLabel}` : ''}`;
  } else if (topicLabel) {
    $('results-title').textContent = topicLabel;
  } else {
    $('results-title').textContent = 'Popular this week';
  }
}

/**
 * Paint the grid, the results header, and the Load-more button.
 *
 * @param {Array|null} appendOnly  when given, only these books are appended
 *   to the existing grid; otherwise the grid is rebuilt from scratch.
 */
function renderGrid(appendOnly = null) {
  const grid = $('book-grid');

  // No matches → empty state instead of an empty grid.
  if (state.books.length === 0) {
    grid.innerHTML = '';
    hide($('load-more'));
    $('results-count').textContent = '';
    $('empty-detail').textContent = state.query
      ? `No books match “${state.query}”${state.topic ? ` in ${state.topic}` : ''}. Try a different spelling or a broader term.`
      : 'No books found for this topic.';
    show($('empty-state'));
    return;
  }

  if (appendOnly) {
    grid.insertAdjacentHTML('beforeend', appendOnly.map(cardTemplate).join(''));
  } else {
    grid.innerHTML = state.books.map(cardTemplate).join('');
  }
  renderHeadline();

  $('results-count').textContent =
    `${formatNumber(state.books.length)} of ${formatNumber(state.count)} books`;

  // Only offer "Load more" while the API still reports a next page.
  state.next ? show($('load-more')) : hide($('load-more'));
}

function renderError(message) {
  $('book-grid').innerHTML = '';
  hide($('load-more'));
  $('results-count').textContent = '';
  $('error-detail').textContent =
    `${message}. Check your connection — Gutendex may also be briefly rate-limiting requests.`;
  show($('error-state'));
}

/** Swap the Load-more button between idle and busy. */
function setLoadMoreBusy(busy) {
  const btn = $('load-more');
  btn.disabled = busy;
  $('load-more-label').textContent = busy ? 'Loading…' : 'Load more books';
  $('load-more-spinner').classList.toggle('hidden', !busy);
}

/* ══════════════ 5. BOOK DETAIL MODAL ══════════════ */

/** Element that had focus before the modal opened, restored on close. */
let lastFocused = null;

function openModal(bookId) {
  const book = bookCache.get(Number(bookId));
  if (!book) return;

  lastFocused = document.activeElement;
  $('modal-body').innerHTML = modalTemplate(book);

  const modal = $('modal');
  modal.hidden = false;
  document.body.classList.add('modal-open');
  // Next frame, so the browser registers the starting styles and animates.
  requestAnimationFrame(() => modal.classList.add('is-open'));
  $('modal-close').focus();
}

function closeModal() {
  const modal = $('modal');
  if (modal.hidden) return;

  modal.classList.remove('is-open');
  document.body.classList.remove('modal-open');
  // Wait out the CSS transition before hiding, so it doesn't snap away.
  setTimeout(() => {
    modal.hidden = true;
    $('modal-body').innerHTML = '';
  }, 200);

  if (lastFocused) lastFocused.focus();
}

function modalTemplate(book) {
  const cover = pickFormat(book.formats, 'image/jpeg') || COVER_FALLBACK;
  const tags = tidySubjects(book.subjects, 12);

  // Map language codes to readable names where the browser can.
  const langNames =
    typeof Intl.DisplayNames === 'function'
      ? new Intl.DisplayNames(['en'], { type: 'language' })
      : null;
  const languages = (book.languages || [])
    .map((code) => {
      try {
        return langNames ? langNames.of(code) : code.toUpperCase();
      } catch {
        return code.toUpperCase();
      }
    })
    .join(', ');

  // Build only the format buttons this book actually offers —
  // a missing format produces nothing at all.
  const formatButtons = FORMAT_SPECS.map((spec) => {
    const href = pickFormat(book.formats, spec.prefix);
    if (!href) return ''; // format not available → button hidden entirely

    const base =
      'js-download flex items-center gap-3 rounded-xl border px-4 py-3 text-left transition';
    const skin = spec.primary
      ? 'border-transparent bg-amber-500 text-stone-950 hover:bg-amber-400'
      : 'border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-800 hover:border-amber-500 hover:bg-amber-50 dark:hover:bg-stone-700';

    return `
      <a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"
         data-format="${escapeHtml(spec.label)}" class="${base} ${skin}">
        <span class="text-lg leading-none">${spec.icon}</span>
        <span class="min-w-0">
          <span class="block text-sm font-semibold">${spec.label}</span>
          <span class="block text-[11px] opacity-70">${spec.hint}</span>
        </span>
      </a>`;
  }).join('');

  return `
    <!-- Header: cover + core metadata -->
    <div class="flex flex-col sm:flex-row gap-5 p-5 sm:p-7 pb-0 sm:pb-0">
      <img src="${escapeHtml(cover)}" alt="Cover of ${escapeHtml(book.title)}"
           onerror="this.onerror=null;this.src='${COVER_FALLBACK}'"
           class="mx-auto sm:mx-0 w-32 sm:w-40 shrink-0 rounded-lg object-cover shadow-lg ring-1 ring-stone-900/10" />

      <div class="min-w-0 flex-1 pr-8">
        <h2 id="modal-title" class="font-serif text-xl sm:text-2xl font-bold leading-tight">${escapeHtml(book.title)}</h2>
        <p class="mt-1.5 text-sm text-stone-500 dark:text-stone-400">${escapeHtml(authorLine(book))}</p>

        ${
          book.authors && book.authors.length && book.authors[0].birth_year
            ? `<p class="mt-0.5 text-xs text-stone-400 dark:text-stone-500">${escapeHtml(book.authors[0].birth_year)}–${escapeHtml(book.authors[0].death_year ?? '')}</p>`
            : ''
        }

        <!-- Metadata chips -->
        <dl class="mt-4 grid grid-cols-2 gap-3 text-xs">
          <div class="rounded-lg bg-stone-100 dark:bg-stone-800 px-3 py-2">
            <dt class="text-stone-500 dark:text-stone-400">Downloads</dt>
            <dd class="mt-0.5 text-sm font-semibold tabular-nums">${formatNumber(book.download_count)}</dd>
          </div>
          <div class="rounded-lg bg-stone-100 dark:bg-stone-800 px-3 py-2">
            <dt class="text-stone-500 dark:text-stone-400">Language${(book.languages || []).length > 1 ? 's' : ''}</dt>
            <dd class="mt-0.5 text-sm font-semibold">${escapeHtml(languages || '—')}</dd>
          </div>
        </dl>
      </div>
    </div>

    <!-- Summary. Gutendex returns a "summaries" array; long ones are clamped
         to three lines behind a toggle so the download buttons stay near the top. -->
    ${
      (book.summaries || []).length
        ? `<div class="px-5 sm:px-7 pt-6">
             <h3 class="mb-2 text-[11px] font-bold uppercase tracking-wider text-stone-400 dark:text-stone-500">Summary</h3>
             <p id="summary-text" class="${book.summaries[0].length > 280 ? 'clamp-3' : ''} text-sm leading-relaxed text-stone-600 dark:text-stone-300">
               ${escapeHtml(book.summaries[0])}
             </p>
             ${
               book.summaries[0].length > 280
                 ? `<button type="button" class="js-summary-toggle mt-1.5 text-xs font-semibold text-amber-600 dark:text-amber-500 hover:underline">Show more</button>`
                 : ''
             }
           </div>`
        : ''
    }

    <!-- Download links -->
    <div class="p-5 sm:p-7">
      <h3 class="mb-3 text-[11px] font-bold uppercase tracking-wider text-stone-400 dark:text-stone-500">Read &amp; download</h3>
      ${
        formatButtons
          ? `<div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">${formatButtons}</div>`
          : `<p class="rounded-xl bg-stone-100 dark:bg-stone-800 px-4 py-3 text-sm text-stone-500 dark:text-stone-400">No downloadable formats were returned for this title.</p>`
      }

      <!-- Topics / subjects -->
      ${
        tags.length
          ? `<h3 class="mb-3 mt-7 text-[11px] font-bold uppercase tracking-wider text-stone-400 dark:text-stone-500">Topics</h3>
             <div class="flex flex-wrap gap-1.5">
               ${tags
                 .map(
                   (t) => `<span class="rounded-md bg-stone-100 dark:bg-stone-800 px-2.5 py-1 text-xs text-stone-600 dark:text-stone-300">${escapeHtml(t)}</span>`
                 )
                 .join('')}
             </div>`
          : ''
      }

      <!-- Bookshelves, when Gutenberg has categorised the title -->
      ${
        (book.bookshelves || []).length
          ? `<h3 class="mb-3 mt-7 text-[11px] font-bold uppercase tracking-wider text-stone-400 dark:text-stone-500">Bookshelves</h3>
             <div class="flex flex-wrap gap-1.5">
               ${book.bookshelves
                 .map(
                   (b) => `<span class="rounded-md border border-stone-200 dark:border-stone-700 px-2.5 py-1 text-xs text-stone-500 dark:text-stone-400">${escapeHtml(String(b).replace(/^Browsing: /, ''))}</span>`
                 )
                 .join('')}
             </div>`
          : ''
      }

      <p class="mt-7 border-t border-stone-200 dark:border-stone-800 pt-4 text-[11px] text-stone-400 dark:text-stone-500">
        Gutenberg ID #${escapeHtml(book.id)} · ${book.copyright ? 'Copyrighted' : 'Public domain'} · Files served by Project Gutenberg
      </p>
    </div>`;
}

/* ══════════════ 6. TOASTS ══════════════ */

/** Show a transient message in the bottom-corner toast stack. */
function toast(message, icon = '✓') {
  const el = document.createElement('div');
  el.className =
    'toast flex items-center gap-3 rounded-xl bg-stone-900 dark:bg-stone-100 px-4 py-3 text-sm ' +
    'text-white dark:text-stone-900 shadow-xl shadow-stone-950/20';
  el.innerHTML = `<span class="text-base leading-none">${icon}</span><span class="min-w-0 flex-1">${escapeHtml(message)}</span>`;
  $('toast-stack').appendChild(el);

  setTimeout(() => {
    el.classList.add('is-leaving');
    el.addEventListener('animationend', () => el.remove(), { once: true });
  }, 3200);
}

/* ══════════════ 7. THEME ══════════════ */

function toggleTheme() {
  const isDark = document.documentElement.classList.toggle('dark');
  localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light');
}

/* ══════════════ 8. EVENTS & BOOT ══════════════ */

/** Apply a new query/topic and reload from page 1. */
function applyFilters({ query, topic }) {
  if (query !== undefined) state.query = query.trim();
  if (topic !== undefined) state.topic = topic;

  // Hide the hero once the user starts narrowing things down.
  $('hero').hidden = Boolean(state.query || state.topic);

  loadBooks({ append: false });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function wireEvents() {
  /* ── Search: debounced so we don't fire a request per keystroke ── */
  const searchInput = $('search-input');
  const runSearch = debounce((value) => applyFilters({ query: value }), SEARCH_DEBOUNCE_MS);

  searchInput.addEventListener('input', (e) => {
    $('search-clear').hidden = e.target.value.length === 0;
    runSearch(e.target.value);
  });

  // Enter searches immediately, skipping the debounce.
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyFilters({ query: searchInput.value });
  });

  $('search-clear').addEventListener('click', () => {
    searchInput.value = '';
    $('search-clear').hidden = true;
    searchInput.focus();
    applyFilters({ query: '' });
  });

  /* ── Topic chips (delegated) ── */
  $('topic-bar').addEventListener('click', (e) => {
    const chip = e.target.closest('.topic-chip');
    if (!chip) return;

    const topic = chip.dataset.topic;
    // Clicking the active chip a second time clears the filter.
    const nextTopic = topic === state.topic ? '' : topic;
    setActiveChip(nextTopic);
    applyFilters({ topic: nextTopic });
  });

  /* ── Grid (delegated): any .js-open element opens the detail modal ── */
  $('book-grid').addEventListener('click', (e) => {
    const trigger = e.target.closest('.js-open');
    if (trigger) openModal(trigger.dataset.bookId);
  });

  /* ── Pagination ── */
  $('load-more').addEventListener('click', () => {
    if (!state.loading && state.next) loadBooks({ append: true });
  });

  /* ── Empty / error recovery ── */
  $('empty-reset').addEventListener('click', () => {
    searchInput.value = '';
    $('search-clear').hidden = true;
    setActiveChip('');
    applyFilters({ query: '', topic: '' });
  });
  $('error-retry').addEventListener('click', () => loadBooks({ append: false }));

  /* ── Modal ── */
  $('modal-close').addEventListener('click', closeModal);
  $('modal-backdrop').addEventListener('click', closeModal);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });

  $('modal-body').addEventListener('click', (e) => {
    // Expand / collapse a long summary.
    const toggle = e.target.closest('.js-summary-toggle');
    if (toggle) {
      const expanded = $('summary-text').classList.toggle('clamp-3');
      toggle.textContent = expanded ? 'Show more' : 'Show less';
      return;
    }

    // Download feedback. The link still navigates normally (target=_blank);
    // this only adds the confirmation toast.
    const link = e.target.closest('.js-download');
    if (!link) return;
    const format = link.dataset.format;
    format === 'Read Online'
      ? toast('Opening the book in a new tab…', '📖')
      : toast(`${format} download started in a new tab.`, '⬇️');
  });

  /* ── Theme ── */
  $('theme-toggle').addEventListener('click', toggleTheme);
}

/** Mark one topic chip active and clear the rest. */
function setActiveChip(topic) {
  document.querySelectorAll('.topic-chip').forEach((chip) => {
    chip.classList.toggle('is-active', chip.dataset.topic === topic);
  });
}

// Boot: wire everything, highlight "All books", load the first page.
wireEvents();
setActiveChip('');
loadBooks({ append: false });
