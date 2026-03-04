import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import * as lancedb from "@lancedb/lancedb";
import pdfParse from "pdf-parse";

type PageText = {
  pageNumber: number;
  text: string;
};

type ChunkRecord = {
  id: string;
  book_title: string;
  content: string;
  embedding: Float32Array;
  page_start: number;
  page_end: number;
  chunk_index: number;
};

const TABLE_NAME = "book_chunks";
const TOKENS_PER_WORD = 1.3;
const CHUNK_TOKENS = 600;
const OVERLAP_TOKENS = 100;
const CHUNK_WORDS = Math.max(1, Math.floor(CHUNK_TOKENS / TOKENS_PER_WORD));
const OVERLAP_WORDS = Math.max(0, Math.floor(OVERLAP_TOKENS / TOKENS_PER_WORD));

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

function chunkPageText(text: string): string[] {
  const words = normalizeWhitespace(text).split(" ").filter(Boolean);
  if (words.length === 0) {
    return [];
  }

  const chunks: string[] = [];
  let start = 0;

  while (start < words.length) {
    const end = Math.min(words.length, start + CHUNK_WORDS);
    const chunk = words.slice(start, end).join(" ").trim();
    if (chunk) {
      chunks.push(chunk);
    }

    if (end >= words.length) {
      break;
    }

    start = Math.max(start + 1, end - OVERLAP_WORDS);
  }

  return chunks;
}

function makeChunkId(bookTitle: string, pageNumber: number, chunkIndex: number): string {
  return `${bookTitle}::p${String(pageNumber)}::c${String(chunkIndex)}`;
}

async function extractPagesFromPdf(pdfPath: string): Promise<PageText[]> {
  const pages: PageText[] = [];

  try {
    const fileBuffer = await readFile(pdfPath);
    await pdfParse(fileBuffer, {
      pagerender: async (pageData: {
        pageIndex?: number;
        getTextContent(options?: {
          normalizeWhitespace?: boolean;
          disableCombineTextItems?: boolean;
        }): Promise<{ items: Array<{ str?: string }> }>;
      }) => {
        const textContent = await pageData.getTextContent({
          normalizeWhitespace: true,
          disableCombineTextItems: false
        });

        const pageText = normalizeWhitespace(
          textContent.items
            .map((item) => (typeof item.str === "string" ? item.str : ""))
            .join(" ")
        );

        const pageNumber =
          typeof pageData.pageIndex === "number"
            ? pageData.pageIndex + 1
            : pages.length + 1;

        pages.push({ pageNumber, text: pageText });
        return pageText;
      }
    });

    return pages;
  } catch {
    throw new Error(`Could not parse PDF: ${basename(pdfPath)}`);
  }
}

async function embedChunk(
  ollamaUrl: string,
  embeddingModel: string,
  chunkText: string
): Promise<Float32Array> {
  const isGemini = embeddingModel.startsWith("gemini-") || ollamaUrl.includes("generativelanguage.googleapis.com");

  if (isGemini) {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      throw new Error("Missing GEMINI_API_KEY (or GOOGLE_API_KEY) for Gemini embeddings");
    }

    const base = ollamaUrl.replace(/\/+$/, "") || "https://generativelanguage.googleapis.com";
    const endpoint = `${base}/v1beta/models/${embeddingModel}:embedContent?key=${encodeURIComponent(apiKey)}`;

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        content: {
          parts: [{ text: chunkText }]
        }
      })
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Gemini embedding request failed (${String(response.status)}): ${body || response.statusText}`
      );
    }

    const payload = (await response.json()) as {
      embedding?: { values?: number[] };
    };
    if (!Array.isArray(payload.embedding?.values)) {
      throw new Error("Gemini embedding response missing 'embedding.values' array");
    }

    return Float32Array.from(payload.embedding.values);
  }

  const endpoint = `${ollamaUrl.replace(/\/+$/, "")}/api/embeddings`;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: embeddingModel,
        prompt: chunkText
      })
    });
  } catch {
    throw new Error(`Ollama not reachable at ${ollamaUrl}`);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Ollama embedding request failed (${String(response.status)}): ${
        body || response.statusText
      }`
    );
  }

  const payload = (await response.json()) as { embedding?: number[] };
  if (!Array.isArray(payload.embedding)) {
    throw new Error("Ollama embedding response missing 'embedding' array");
  }

  return Float32Array.from(payload.embedding);
}

export async function indexBook(
  pdfPath: string,
  bookTitle: string,
  lanceDbPath: string,
  ollamaUrl: string,
  embeddingModel: string,
  onProgress: (current: number, total: number) => void
): Promise<void> {
  const pages = await extractPagesFromPdf(pdfPath);

  const chunkPlan: Array<{ content: string; pageNumber: number; chunkIndex: number }> = [];
  let chunkIndex = 0;

  for (const page of pages) {
    const chunks = chunkPageText(page.text);
    for (const content of chunks) {
      chunkPlan.push({
        content,
        pageNumber: page.pageNumber,
        chunkIndex
      });
      chunkIndex += 1;
    }
  }

  const totalChunks = chunkPlan.length;
  const records: ChunkRecord[] = [];
  let processed = 0;

  for (const item of chunkPlan) {
    const embedding = await embedChunk(ollamaUrl, embeddingModel, item.content);
    records.push({
      id: makeChunkId(bookTitle, item.pageNumber, item.chunkIndex),
      book_title: bookTitle,
      content: item.content,
      embedding,
      page_start: item.pageNumber,
      page_end: item.pageNumber,
      chunk_index: item.chunkIndex
    });

    processed += 1;
    onProgress(processed, totalChunks);
  }

  const db = await lancedb.connect(lanceDbPath);
  const tableNames = await db.tableNames();
  const tableExists = tableNames.includes(TABLE_NAME);

  if (!tableExists) {
    if (records.length > 0) {
      await db.createTable(TABLE_NAME, records, { mode: "create" });
    }
    return;
  }

  const table = await db.openTable(TABLE_NAME);
  const existingRowsForBook = await table.countRows(
    `book_title = '${escapeSqlString(bookTitle)}'`
  );

  if (existingRowsForBook > 0) {
    await db.dropTable(TABLE_NAME);
    if (records.length > 0) {
      await db.createTable(TABLE_NAME, records, { mode: "create" });
    }
    return;
  }

  if (records.length > 0) {
    await table.add(records);
  }
}
