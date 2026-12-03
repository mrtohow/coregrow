/** AI editor server calls (results are cached per file on the server; transcripts also here). */
import { api } from "./api";
import type { SubjectPoint, Transcript } from "./aiedit";

// ---------------------------------------------------------------- server calls (cached per file)
const tCache: Record<string, Transcript> = {};
export async function getTranscript(mediaId: string): Promise<Transcript | null> {
  if (tCache[mediaId]) return tCache[mediaId];
  try { return (tCache[mediaId] = await api<Transcript>(`/media/${mediaId}/transcript`)); } catch { return null; }
}
export async function makeTranscript(mediaId: string, language?: string | null, force = false): Promise<Transcript> {
  return (tCache[mediaId] = await api<Transcript>(`/media/${mediaId}/transcript`, { method: "POST", json: { language: language || null, force } }));
}
export async function getSilences(mediaId: string, thresholdDb: number, minS: number): Promise<[number, number][]> {
  return (await api<{ silences: [number, number][] }>(`/media/${mediaId}/silences?threshold_db=${thresholdDb}&min_s=${minS}`)).silences;
}
export const getBeats = (mediaId: string) => api<{ bpm: number | null; beats: number[] }>(`/media/${mediaId}/beats`);
export const getSubjectTrack = async (mediaId: string) => (await api<{ points: SubjectPoint[] }>(`/media/${mediaId}/subject-track`, { method: "POST" })).points;
