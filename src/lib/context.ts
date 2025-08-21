import { Pinecone } from "@pinecone-database/pinecone";
import { convertToAscii } from "./utils";
import { getEmbeddings } from "./embedings";

// Query Pinecone index for embeddings that match a given vector
export async function getMatchesFromEmbeddings(
  embeddings: number[],
  fileKey: string
) {
  // Initialize Pinecone client
  const pinecone = new Pinecone({
    apiKey: process.env.PINECONE_API_KEY as string,
  });

  // Select the index you created in Pinecone
  const index = pinecone.index("aipdfreader");

  try {
    // Use fileKey as a namespace (converted to ASCII so it's safe for Pinecone)
    // → ensures each file's embeddings are stored separately
    const namespace = convertToAscii(fileKey);

    // Query the index with the given embedding vector
    const queryResponse = await index.namespace(namespace).query({
      vector: embeddings, // The query embedding
      topK: 5, // Return top 5 most similar vectors
      includeMetadata: true, // Include stored metadata (text, page, etc.)
      includeValues: false, // No need for the actual embedding values
    });

    // Return the matches (or empty array if none)
    return queryResponse.matches || [];
  } catch (error) {
    console.error("❌ Error querying embeddings:", error);
    throw error; // re-throw so caller can handle it
  }
}

// Given a natural language query, fetch matching context from Pinecone
export async function getContext(query: string, fileKey: string) {
  // 1. Convert the query string into embeddings
  const queryEmbeddings = await getEmbeddings(query); // this part coming from open ai embedding, chat response convert to embedding and come here

  // 2. Search Pinecone for matches using those embeddings
  const matches = await getMatchesFromEmbeddings(queryEmbeddings, fileKey);
  console.log("Matches:", matches);

  // 3. Filter out low-confidence matches (score <= 0.2)
  const qualifyingDocs = matches.filter(
    (match) => match.score && match.score > 0.2
  );

  // 4. Metadata stored in Pinecone should have text + page info
  type Metadata = {
    text: string;
    pageNumber: number;
  };

  // 5. Extract the text chunks from metadata
  const docs = qualifyingDocs.map((match) => (match.metadata as Metadata).text);

  // 6. Join all text chunks into one string, trim to max 3000 chars
  return docs.join("\n").substring(0, 3000);
}
