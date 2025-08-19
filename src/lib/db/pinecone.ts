import { Pinecone, PineconeRecord } from "@pinecone-database/pinecone";
import { downloadFromS3 } from "../s3-server";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";

import md5 from "md5";
// import {
//   Document,
//   RecursiveCharacterTextSplitter,
// } from "@pinecone-database/doc-splitter";
import { convertToAscii } from "../utils";

import { getEmbeddings } from "../embedings";
import { TokenTextSplitter } from "langchain/text_splitter";
import { encoding_for_model } from "@dqbd/tiktoken";
import { Document } from "@pinecone-database/doc-splitter";
import type { PDFPage } from "@/app/types/pdftype";
import { get_encoding } from "@dqbd/tiktoken";
let pinecone: Pinecone | null = null;

export const getPinecone = async () => {
  if (!pinecone) {
    pinecone = new Pinecone({
      apiKey: process.env.PINECONE_API_KEY as string,
    });
  }
  return pinecone;
};

export async function loadS3IntoPinecone(fileKey: string) {
  //1.obtain the pdf-> downland and read from pdf
  console.log("downloading s3 into file system ");
  const file_name = await downloadFromS3(fileKey);
  if (!file_name) {
    throw new Error("could not download from s3");
  }

  const loader = new PDFLoader(file_name, {
    parsedItemSeparator: "",
  });
  const pages = (await loader.load()) as PDFPage[];

  //2. split and segment the pdf
  const documents = await prepareDocumentsTokenAware(pages);
  //3.vectorise and embed individual docs

  // already flat
  const vectors = await Promise.all(documents.map(embedDocument));

  // console.log(" vectors: ", vectors);
  //4.upload to pinecone
  const client = await getPinecone();
  const namespace = convertToAscii(fileKey);
  const pineconeIndex = client.index("aipdfreader").namespace(namespace);

  console.log("inserting vectors into pinecone (batched)");
  // optional: quick log
  console.log("total vectors:", vectors.length);

  try {
    await upsertInBatches(pineconeIndex, vectors, 100); // <= you can tune 50/100/200
    console.log("done upserting");
  } catch (error) {
    console.log("upsert error", error);
  }

  return documents;
}

function truncateByTokens(s: string, max = 120) {
  const enc = get_encoding("cl100k_base");
  const ids = enc.encode(s);
  const out = enc.decode(ids.slice(0, max));
  enc.free();
  return out;
}

async function embedDocument(doc: Document) {
  try {
    const embedding = await getEmbeddings(doc.pageContent);

    // stable id uses content + position info to avoid accidental collisions
    const id = md5(
      `${doc.pageContent}:${doc.metadata.pageStart}-${doc.metadata.pageEnd}:${doc.metadata.charStart}-${doc.metadata.charEnd}`
    );

    // optional: token count for debugging
    const enc = get_encoding("cl100k_base");
    const tokenCount = enc.encode(doc.pageContent).length;
    enc.free();

    return {
      id,
      values: embedding,
      metadata: {
        // short preview for UI
        text: truncateByTokens(doc.pageContent, 120),
        // location metadata (useful for highlighting later)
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

export const truncateStringByBytes = (str: string, bytes: number) => {
  const enc = new TextEncoder();
  return new TextDecoder("utf-8").decode(enc.encode(str).slice(0, bytes));
};
// convert all docs into pieces of paragpaphs for vector
function normalizePageText(raw: string) {
  return raw
    .replace(/\r/g, "\n")
    .replace(/-\n\s*/g, "") // fix “hy-\nphenation”
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}

// remove repeated header/footer lines that pollute chunks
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

// Generic splitter: respects bullets, numbers, and line breaks (safe for all PDFs)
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

  const fits = (cur: string, next: string) =>
    enc.encode(cur ? cur + " " + next : next).length <= maxTokens;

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
