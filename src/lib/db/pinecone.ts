// ============================================================================
// Imports
// ============================================================================
import { Pinecone, PineconeRecord } from "@pinecone-database/pinecone";
import { downloadFromS3 } from "../s3-server";
import md5 from "md5";
import { convertToAscii } from "../utils";
import { getEmbeddings } from "../embedings";
import { TokenTextSplitter } from "langchain/text_splitter";
import { encoding_for_model } from "@dqbd/tiktoken";
import { Document } from "@pinecone-database/doc-splitter";
import type { PDFPage } from "@/app/types/pdftype";
import { get_encoding } from "@dqbd/tiktoken";
import { getDocument } from "pdfjs-dist";
import fs from "fs";

// ============================================================================
// Pinecone client (singleton)
// ============================================================================
let pinecone: Pinecone | null = null;

/**
 * Get (or create) a shared Pinecone client instance.
 */
export const getPinecone = async () => {
  if (!pinecone) {
    pinecone = new Pinecone({
      apiKey: process.env.PINECONE_API_KEY as string,
    });
  }
  return pinecone;
};

// ============================================================================
// Ingestion pipeline: S3 -> PDF -> chunks -> embeddings -> Pinecone
// ============================================================================
/**
 * Download a PDF from S3 by fileKey, extract, chunk, embed, and upsert into Pinecone.
 */
export async function loadS3IntoPinecone(fileKey: string) {
  // 1) Download the file into local FS
  console.log("downloading s3 into file system ");
  const file_name = await downloadFromS3(fileKey);
  if (!file_name) {
    throw new Error("could not download from s3");
  }

  // 2) Extract raw text lines per page via pdf.js
  const pages = await extractWithPdfjs(file_name);

  // 3) Convert pages into token-aware, overlap-friendly documents
  const documents = await prepareDocumentsTokenAware(pages);

  // 4) Vectorize documents with your embedding model
  //    (document array already flat)
  const vectors = await Promise.all(documents.map(embedDocument));

  // 5) Upsert vectors to Pinecone, namespaced by the file key (ASCII-safe)
  const client = await getPinecone();
  const namespace = convertToAscii(fileKey);
  const pineconeIndex = client.index("aipdfreader").namespace(namespace);

  console.log("inserting vectors into pinecone (batched)");
  console.log("total vectors:", vectors.length);

  try {
    // batch size can be tuned (50/100/200...)
    await upsertInBatches(pineconeIndex, vectors, 100);
    console.log("done upserting");
  } catch (error) {
    console.log("upsert error", error);
  }

  return documents;
}

// ============================================================================
// Small utilities
// ============================================================================
/**
 * Truncate a string by token count using cl100k_base.
 */
function truncateByTokens(s: string, max = 120) {
  const enc = get_encoding("cl100k_base");
  const ids = enc.encode(s);
  const out = enc.decode(ids.slice(0, max));
  enc.free();
  return out;
}

/**
 * Truncate a string by byte length (UTF-8 aware).
 */
export const truncateStringByBytes = (str: string, bytes: number) => {
  const enc = new TextEncoder();
  return new TextDecoder("utf-8").decode(enc.encode(str).slice(0, bytes));
};

// ============================================================================
// Text normalization + header/footer stripping + sentence/block splitting
// ============================================================================
/**
 * Normalize per-page text: fix hyphenation, collapse whitespace/newlines, trim.
 */
function normalizePageText(raw: string) {
  return raw
    .replace(/\r/g, "\n")
    .replace(/-\n\s*/g, "") // fix “hy-\nphenation”
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/**
 * Remove repeating headers/footers that appear on most pages (noise for RAG).
 */
function stripHeadersFooters(pages: string[]) {
  const first: Record<string, number> = {};
  const last: Record<string, number> = {};
  pages.forEach((p) => {
    const lines = p.split("\n");
    if (lines[0]) first[lines[0]] = (first[lines[0]] ?? 0) + 1;
    if (lines.at(-1)) last[lines.at(-1)!] = (last[lines.at(-1)!] ?? 0) + 1;
  });
  const header = Object.entries(first).find(
    ([, c]) => c > pages.length * 0.6
  )?.[0];
  const footer = Object.entries(last).find(
    ([, c]) => c > pages.length * 0.6
  )?.[0];

  return pages.map((p) => {
    const lines = p.split("\n");
    if (header && lines[0] === header) lines.shift();
    if (footer && lines.at(-1) === footer) lines.pop();
    return lines.join("\n");
  });
}

/**
 * Conservative splitter:
 * - Respects bullets, numbered lists, and explicit newlines
 * - Then splits into sentences for more natural chunk boundaries
 */
function sentenceSplit(text: string): string[] {
  // Step 1: split at bullets, numbers, or explicit newlines
  const blocks = text
    .split(/\n(?=•\s|-\s|\*\s|\d+\.\s)/) // bullet-like starts
    .flatMap((b) => b.split(/\n+/)); // multiple newlines → separate blocks

  // Step 2: split each block by sentence boundaries
  const sentences = blocks.flatMap((block) =>
    block
      .split(/(?<=[.!?])\s+(?=[A-Z0-9“"'\(])/)
      .map((s) => s.trim())
      .filter(Boolean)
  );

  return sentences;
}

// ============================================================================
// Embedding of a single Document into a PineconeRecord
// ============================================================================
/**
 * Embed a chunk and produce a Pinecone-ready vector with useful metadata.
 */
async function embedDocument(doc: Document) {
  try {
    const embedding = await getEmbeddings(doc.pageContent);

    // Stable id: content + positional metadata helps avoid collisions
    const id = md5(
      `${doc.pageContent}:${doc.metadata.pageStart}-${doc.metadata.pageEnd}:${doc.metadata.charStart}-${doc.metadata.charEnd}`
    );

    // Optional observability: token count of the chunk
    const enc = get_encoding("cl100k_base");
    const tokenCount = enc.encode(doc.pageContent).length;
    enc.free();

    return {
      id,
      values: embedding,
      metadata: {
        // short preview for UI
        text: truncateByTokens(doc.pageContent, 120),
        // positional metadata (handy for highlighting/snippets)
        pageStart: doc.metadata.pageStart,
        pageEnd: doc.metadata.pageEnd,
        charStart: doc.metadata.charStart,
        charEnd: doc.metadata.charEnd,
        tokenCount,
      },
    } as unknown as PineconeRecord;
  } catch (error) {
    console.log("error embedding document", error);
    throw error;
  }
}

// ============================================================================
// Chunking: token-aware preparation with overlap
// ============================================================================
/**
 * Build token-aware blocks from pages, then add overlap for smoother retrieval.
 */
export async function prepareDocumentsTokenAware(pages: PDFPage[]) {
  // 1) clean each page
  const cleaned = pages.map((p) => normalizePageText(p.pageContent));
  // 2) drop repeating headers/footers
  const stripped = stripHeadersFooters(cleaned);
  // 3) join pages (don’t respect page boundaries)
  const pageOffsets: number[] = [];
  let cursor = 0;
  stripped.forEach((p) => {
    pageOffsets.push(cursor);
    cursor += p.length + 1;
  });
  const full = stripped.join("\n");

  // 4) build sentence blocks up to ~900 tokens
  const enc = encoding_for_model("text-embedding-3-large"); // you use this model
  const maxTokens = 900;
  const sentences = sentenceSplit(full);

  const blocks: { text: string; start: number; end: number }[] = [];
  let buf = "";
  let startIdx = 0;
  let searchFrom = 0;

  // Helper: determine if adding the next sentence keeps us under token limit
  const fits = (cur: string, next: string) =>
    enc.encode(cur ? cur + " " + next : next).length <= maxTokens;

  // Build coarse blocks of ~maxTokens
  for (const s of sentences) {
    if (!buf) {
      buf = s;
      startIdx = full.indexOf(s, searchFrom);
      searchFrom = startIdx;
      continue;
    }
    if (fits(buf, s)) {
      buf += " " + s;
    } else {
      const endIdx = startIdx + buf.length;
      blocks.push({ text: buf, start: startIdx, end: endIdx });
      buf = s;
      startIdx = full.indexOf(s, endIdx);
      searchFrom = startIdx;
    }
  }
  if (buf)
    blocks.push({ text: buf, start: startIdx, end: startIdx + buf.length });

  // 5) optional: add overlap with TokenTextSplitter for smoother joins
  const overlapper = new TokenTextSplitter({
    encodingName: "cl100k_base",
    chunkSize: maxTokens,
    chunkOverlap: 120,
  });

  // Final documents with overlap and page mapping
  const docs: Document[] = [];
  for (const b of blocks) {
    const parts = await overlapper.splitText(b.text);
    for (const t of parts) {
      // map char range to page numbers
      const pageStart = pageOffsets.findIndex(
        (off, i) =>
          off <= b.start &&
          (i === pageOffsets.length - 1 || pageOffsets[i + 1] > b.start)
      );
      const pageEnd = pageOffsets.findIndex(
        (off, i) =>
          off <= b.end &&
          (i === pageOffsets.length - 1 || pageOffsets[i + 1] > b.end)
      );

      docs.push(
        new Document({
          pageContent: t,
          metadata: {
            pageStart: pageStart + 1,
            pageEnd: pageEnd + 1,
            charStart: b.start,
            charEnd: b.end,
          },
        })
      );
    }
  }
  enc.free(); // free tiktoken encoding
  return docs;
}

// ============================================================================
// Pinecone upsert helper (batched)
// ============================================================================
/**
 * Upsert vectors in batches for throughput and stability.
 */
async function upsertInBatches(
  index: ReturnType<Pinecone["index"]>,
  vectors: PineconeRecord[],
  batchSize = 100
) {
  for (let i = 0; i < vectors.length; i += batchSize) {
    const batch = vectors.slice(i, i + batchSize);
    await index.upsert(batch);
  }
}

// ============================================================================
// PDF extraction via pdf.js
// ============================================================================
/**
 * Extract text per page with pdf.js:
 * - Groups items into lines (y proximity with tolerance)
 * - Sorts lines top→bottom, items left→right
 * - Applies light cleanup of punctuation/whitespace
 */
async function extractWithPdfjs(filePath: string): Promise<PDFPage[]> {
  const data = new Uint8Array(fs.readFileSync(filePath));
  const pdf = await getDocument({ data }).promise;

  const pages: PDFPage[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent({});

    // pdf.js items carry text (str) and transform matrix
    const items = content.items as Array<{ str: string; transform: number[] }>;

    // group into lines (merge items within small y tolerance)
    const tol = 2;
    const linesMap = new Map<number, { str: string; x: number; y: number }[]>();
    for (const it of items) {
      const str = it.str ?? "";
      const tr = it.transform ?? [];
      const x = Number(tr[4] ?? 0);
      const y = Math.round(Number(tr[5] ?? 0));
      let key = y;

      // find an existing line within tolerance to merge into
      for (const k of linesMap.keys())
        if (Math.abs(k - y) <= tol) {
          key = k;
          break;
        }

      const arr = linesMap.get(key) || [];
      arr.push({ str, x, y });
      linesMap.set(key, arr);
    }

    // lines: sort top→bottom (y desc), then characters left→right (x asc)
    const lines = [...linesMap.entries()]
      .sort((a, b) => b[0] - a[0]) // top→bottom
      .map(([, arr]) =>
        arr
          .sort((a, b) => a.x - b.x)
          .map((i) => i.str)
          .join("")
      );

    // produce clean page text
    const text = lines
      .join("\n")
      .replace(/-\s*\n\s*/g, "") // de-hyphenate wrapped words
      .replace(/,([A-Za-z0-9])/g, ", $1")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    pages.push({
      pageContent: text,
      metadata: { loc: { pageNumber: p } },
    } as PDFPage);
  }
  return pages;
}
