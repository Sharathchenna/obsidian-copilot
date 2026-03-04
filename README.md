# Codex Vault Chat

Obsidian desktop plugin to chat with your notes and documents (`.md`, `.txt`, `.docx`, `.pdf`) using OpenAI OAuth, plus a standalone indexing module for embedding book chunks into LanceDB.

## What this project includes

- Obsidian chat side panel with context grounding and source citations
- Privacy-first controls (explicit consent + outbound toggle)
- Current-file-only mode (recommended for reliability and speed)
- PDF text extraction with on-device OCR fallback
- OAuth login flow (OpenAI/Codex-style)
- `src/indexer.ts` for PDF chunking + embeddings + LanceDB storage

## Tech stack

- TypeScript
- Obsidian plugin API
- `pdfjs-dist`, `tesseract.js`, `mammoth`
- LanceDB (`@lancedb/lancedb`)
- PDF parsing utility (`pdf-parse`) for the standalone indexer

## Plugin quick start

1. Install dependencies

```bash
npm install
```

2. Build plugin

```bash
npm run build
```

3. Copy plugin files to your vault

```text
<vault>/.obsidian/plugins/codex-vault-chat/
```

Copy these files:
- `manifest.json`
- `main.js`
- `styles.css`

4. Enable plugin in Obsidian

- Open **Settings -> Community plugins**
- Enable **Codex Vault Chat**

5. Configure plugin settings

- Enable privacy consent
- Enable outbound requests
- Sign in via OpenAI OAuth
- Keep **Use current file only** enabled (recommended)

## Standalone indexing module (`src/indexer.ts`)

`indexBook(...)` indexes a PDF into LanceDB by:

1. Parsing PDF pages
2. Chunking page text (~600 token chunks with overlap)
3. Creating embeddings
4. Writing rows to `book_chunks`

### Function signature

```ts
export async function indexBook(
  pdfPath: string,
  bookTitle: string,
  lanceDbPath: string,
  ollamaUrl: string,
  embeddingModel: string,
  onProgress: (current: number, total: number) => void
): Promise<void>
```

### Install indexer dependencies

```bash
npm install pdf-parse @lancedb/lancedb
npm install -D tsx
```

### Example: Gemini embeddings

Set your key:

```bash
export GEMINI_API_KEY="your_key_here"
```

Run:

```bash
npx tsx <<'TS'
import { indexBook } from "./src/indexer.ts";

await indexBook(
  "/absolute/path/to/book.pdf",
  "My Book Title",
  "./.lancedb",
  "https://generativelanguage.googleapis.com",
  "gemini-embedding-001",
  (current, total) => console.log(`Progress: ${current}/${total}`)
);

console.log("Done indexing.");
TS
```

### Example: Ollama embeddings

```bash
npx tsx <<'TS'
import { indexBook } from "./src/indexer.ts";

await indexBook(
  "/absolute/path/to/book.pdf",
  "My Book Title",
  "./.lancedb",
  "http://localhost:11434",
  "nomic-embed-text",
  (current, total) => console.log(`Progress: ${current}/${total}`)
);

console.log("Done indexing.");
TS
```

## Project structure

- `main.ts` - Obsidian plugin implementation
- `src/indexer.ts` - standalone PDF -> embedding -> LanceDB pipeline
- `manifest.json` - Obsidian plugin manifest
- `styles.css` - chat panel styling

## Current status

This is an active MVP and APIs can change as auth and retrieval behavior evolve.
