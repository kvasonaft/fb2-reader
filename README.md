# FB2 Reader

An [Obsidian](https://obsidian.md) plugin for reading FictionBook (`.fb2`) files directly in your vault. Works on desktop and mobile.

## Features

- **Reader view.** Open a `.fb2` file and it renders as a formatted book: cover, title page, authors, annotation, chapters, poems, quotes, footnotes, images, and tables.
- **Page turns or continuous scrolling.** New installations open books one page at a time. Use the arrow keys, Page Up / Page Down, or tap the left or right half of the page. Change **Reading mode** in settings to switch layouts.
- **Footnotes.** In paged mode, notes appear below the text on the page where they are referenced. A single line of space separates the text from the footnote rule. Only the last note can continue on the next page, under its original number. In scroll mode, select a superscript to read the endnote, then use **Вернуться к тексту** or Escape to return to the same marker.
- **Table of contents.** The sidebar lists chapters at 110% of the interface font size. Select a chapter to go to it.
- **In-book search.** Find words and phrases in the current book from the table of contents panel.
- **Reading position.** The plugin remembers where you stopped in each book (up to 300 books) and takes you back there when you reopen it.
- **Appearance settings.** Theme (light / dark / sepia / Solarized dark or follow Obsidian), font family, font size, line height, and text color.
- **Encoding detection.** Older FB2 books in windows-1251 and other legacy encodings are decoded automatically.

## Usage

Put a `.fb2` file anywhere in your vault and click it — it opens in the reader. The first book adds a table of contents tab to the right sidebar without expanding it. The tab follows the last active book. If you close the tab, use **Open table of contents** to bring it back.

The reader matches FB2 links with `type="note"` to sections in `<body name="notes">`. If the window is too small for a text line and its notes, or a block cannot be divided, the reader falls back to endnotes. Widen the window or reduce the font size to retry page-foot layout.

Note: zipped books (`.fb2.zip`) are not supported — unpack them to plain `.fb2` first. Obsidian identifies files by their final extension only, so claiming `.zip` would hijack every archive in the vault.

### Search a book

Type in the field above the chapters and select **Search**. Typing alone does
not start a search. The reader searches from the beginning and ignores case.
Spaces and punctuation separate words, so `Сен Лазар` matches `Сен-Лазар`.
The search covers the book text, headings and annotation. It skips footnote
numbers and note text.

The reader reverses the book colours for visible matches and underlines the
current one. Use **Previous** and **Next** to move between them. A count such
as **1 of 12 found** covers the part searched so far. **Next** at the last
known match searches further. Once the reader reaches the end, the count
shows the final total.

Use **Clear** to keep your new place or **Return to reading** to go back to
where you started. Each open book has its own search. Closing the book clears
the query and results.

## Installation

### From community plugins

Search for **FB2 Reader** in Settings → Community plugins (once the plugin is accepted into the catalog).

### Manual

1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](../../releases/latest).
2. Copy them into `<your vault>/.obsidian/plugins/fiction-book-reader/`.
3. Reload Obsidian and enable **FB2 Reader** in Settings → Community plugins.

## Development

```bash
npm install
npm run dev    # watch mode, rebuilds main.js on change
npm run build  # typecheck + production build
```

The plugin entry point is `src/main.ts`. Footnote navigation, page calculation and DOM measurement are in `src/footnotes.ts`, `src/pagination.ts` and `src/page-renderer.ts`. esbuild bundles the plugin into `main.js`.

### Testing

Use Node 22.18+ for the TypeScript tests.

```bash
npm test
npm run --silent test:layout > /tmp/fb2-layout.html
npm run --silent test:search > /tmp/fb2-search.html
```

Open both generated HTML files in a browser. The search test uses a simulated Obsidian workspace and reports **OK search** with timings for 1, 5 and 10 million characters in the tab title. Open the layout test separately. It runs a standalone layout test with 300 notes and displays **OK** and three page counts on success. The first and last counts should match. Failures appear in the tab title.

For an Obsidian check, copy the three books from `tests/fixtures` to a test vault. Open `notes.fb2` in a narrow pane, turn through both chapters, resize the pane and reopen the book. Check for missing or repeated lines, misplaced markers and clipped continuations. Switch to scroll mode and test both occurrences of note 1, including closing the book while visiting the note. In `illustrated.fb2`, reopen the book in the middle of the long paragraph after the tall illustration and verify the same page is restored. Verify that `plain.fb2` still opens without a footer.

## License

[MIT](LICENSE)
