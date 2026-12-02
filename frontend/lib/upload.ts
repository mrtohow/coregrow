import { API_URL, ApiError, api } from "./api";

export type UploadProgress = { file: string; sent: number; total: number; status: "uploading" | "finishing" | "done" | "error"; error?: string };

const KEY = (f: File) => `cg-upload:${f.name}:${f.size}:${f.lastModified}`;

/**
 * Resumable chunked upload. The server keeps which chunks it has; if the browser or
 * network drops, calling this again with the same file resumes from the missing chunks.
 */
export async function uploadFile(file: File, projectId: string | null, onProgress: (p: UploadProgress) => void): Promise<any> {
  let uploadId = localStorage.getItem(KEY(file));
  let status: { received: number[]; total_chunks: number; chunk_bytes: number; status: string } | null = null;
  if (uploadId) {
    try {
      const s = await api(`/uploads/${uploadId}`);
      if (s.status === "open") status = s;
    } catch { /* expired or unknown: start a new upload */ }
  }
  if (!uploadId || !status) {
    const init = await api("/uploads", { method: "POST", json: { filename: file.name, size_bytes: file.size, project_id: projectId } });
    uploadId = init.upload_id as string;
    status = { received: [], total_chunks: init.total_chunks, chunk_bytes: init.chunk_bytes, status: "open" };
    localStorage.setItem(KEY(file), uploadId);
  }
  const cb = status.chunk_bytes;
  const have = new Set(status.received);
  let sent = have.size * cb;
  onProgress({ file: file.name, sent: Math.min(sent, file.size), total: file.size, status: "uploading" });

  for (let i = 0; i < status.total_chunks; i++) {
    if (have.has(i)) continue;
    const blob = file.slice(i * cb, Math.min((i + 1) * cb, file.size));
    let attempt = 0;
    for (;;) {
      try {
        const res = await fetch(`${API_URL}/uploads/${uploadId}/chunks/${i}`, { method: "PUT", body: blob, credentials: "include" });
        if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({})))?.detail || `Chunk ${i} failed`);
        break;
      } catch (e: any) {
        if (++attempt >= 5 || (e instanceof ApiError && e.status < 500 && e.status !== 0)) {
          onProgress({ file: file.name, sent, total: file.size, status: "error", error: e.message + " — retry to resume" });
          throw e;
        }
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    sent += blob.size;
    onProgress({ file: file.name, sent, total: file.size, status: "uploading" });
  }
  onProgress({ file: file.name, sent: file.size, total: file.size, status: "finishing" });
  const media = await api(`/uploads/${uploadId}/complete`, { method: "POST" });
  localStorage.removeItem(KEY(file));
  onProgress({ file: file.name, sent: file.size, total: file.size, status: "done" });
  return media;
}
