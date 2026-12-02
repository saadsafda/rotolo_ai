export type Embed = (text: string) => Promise<Float32Array>;
export type EmbedBatch = (texts: string[], signal: AbortSignal) => Promise<(Float32Array | null)[]>;

const dimensions = 512;
export const supportedEmbeddingProvider = "openai";

export function openAIEmbeddings(http: typeof fetch, key: string): EmbedBatch {
  return async (texts, signal) => {
    const response = await http("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify({ model: "text-embedding-3-small", dimensions, input: texts, encoding_format: "float" }),
      signal,
    });
    if (!response.ok) throw Error("Gmail embeddings unavailable");
    const { data } = await response.json();
    if (!Array.isArray(data) || data.length !== texts.length) throw Error("Invalid embedding response");
    const ordered: (Float32Array | null)[] = Array.from({ length: texts.length }, () => null);
    for (const item of data) {
      const index = item?.index;
      const values = item?.embedding;
      if (!Number.isInteger(index) || index < 0 || index >= ordered.length || ordered[index] ||
        !Array.isArray(values) || values.length !== dimensions || !values.every(Number.isFinite) ||
        !values.some(value => value !== 0)) throw Error("Invalid embedding response");
      ordered[index] = Float32Array.from(values);
    }
    return ordered;
  };
}
