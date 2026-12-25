/**
 * `sdk.embeddings` for tests: a tiny "model" that hashes each word into one of 64 dimensions, with
 * a few synonyms sharing a word, so a query can find a page by meaning with no word in common.
 * It can start unavailable (`downloading`) and become ready later.
 */
import type {
  ExtensionEmbeddingsEmbedResult,
  ExtensionEmbeddingsInfo,
  ExtensionEmbeddingsSdk,
} from '@openwaggle/extension-sdk'

const DIMENSIONS = 64
const MODEL_ID = 'fake-multilingual-e5-small'
const SYNONYMS: Readonly<Record<string, string>> = {
  automobile: 'car',
  vehicle: 'car',
  sedan: 'car',
  physician: 'doctor',
  dentist: 'doctor',
  clinic: 'doctor',
}

function hash(word: string) {
  let value = 0
  for (const character of word) value = (value * 31 + (character.codePointAt(0) ?? 0)) >>> 0
  return value % DIMENSIONS
}

function vectorOf(text: string) {
  const vector = Array.from({ length: DIMENSIONS }, () => 0)
  const words = text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
  for (const word of words ?? []) {
    const index = hash(SYNONYMS[word] ?? word)
    vector[index] = (vector[index] ?? 0) + 1
  }
  return vector
}

export function createFakeEmbeddings(options: { readonly ready?: boolean } = {}) {
  let ready = options.ready ?? true
  const calls = { passage: 0, query: 0 }
  const unavailable = { available: false, state: 'downloading' } as const
  const embeddings: ExtensionEmbeddingsSdk = {
    info: async () => {
      const info: ExtensionEmbeddingsInfo = ready
        ? { available: true, modelId: MODEL_ID, dimensions: DIMENSIONS }
        : unavailable
      return info
    },
    embed: async (request) => {
      calls[request.purpose] += 1
      const result: ExtensionEmbeddingsEmbedResult = ready
        ? {
            available: true,
            modelId: MODEL_ID,
            dimensions: DIMENSIONS,
            vectors: request.texts.map(vectorOf),
          }
        : unavailable
      return result
    },
  }
  return {
    ...embeddings,
    calls,
    makeReady: () => {
      ready = true
    },
  }
}
