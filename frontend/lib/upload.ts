import { useCallback, useRef, useState } from "react";
import { API_URL, ApiError, api } from "./api";

export type UploadProgress = { file: string; sent: number; total: number; status: "queued" | "uploading" | "finishing" | "done" | "error"; error?: string };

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

// ---------------------------------------------------------------- many files at once

/** Files that are never media: skipped when a whole folder is dropped. */
const JUNK = /^(\.|~\$|Thumbs\.db$|desktop\.ini$)/i;

/**
 * Every file in a drop, including the contents of dropped folders (and their sub-folders).
 * Hidden/system files such as .DS_Store are skipped.
 */
export async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const entries = Array.from(dt.items || []).filter((i) => i.kind === "file").map((i) => (i as any).webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return Array.from(dt.files).filter((f) => !JUNK.test(f.name));
  const out: File[] = [];
  const walk = async (entry: any): Promise<void> => {
    if (entry.isFile) {
      const f: File = await new Promise((ok, bad) => entry.file(ok, bad));
      if (!JUNK.test(f.name)) out.push(f);
    } else if (entry.isDirectory && !JUNK.test(entry.name)) {
      const reader = entry.createReader();
      // readEntries returns at most ~100 entries per call: keep reading until it returns none
      for (;;) {
        const batch: any[] = await new Promise((ok, bad) => reader.readEntries(ok, bad));
        if (!batch.length) break;
        for (const e of batch) await walk(e);
      }
    }
  };
  for (const e of entries) await walk(e);
  return out;
}

export const hasFiles = (dt: DataTransfer | null) => !!dt && Array.from(dt.types).includes("Files");

export type UploadItem = UploadProgress & { key: string };
export const fileKey = (f: File) => `${f.name}:${f.size}:${f.lastModified}`;

/**
 * Upload queue for any number of files: three at a time, each resumable.
 * Shared by the whole project (media panel, timeline, preview) so one list shows every upload.
 */
export function useUploader(projectId: string | null, onChanged: () => void, concurrency = 3) {
  const [items, setItems] = useState<Record<string, UploadItem>>({});
  const [failed, setFailed] = useState<File[]>([]);
  const queue = useRef<File[]>([]);
  const running = useRef(0);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  /** per-file "uploaded" callbacks (media, or null when it failed): used to place files dropped on the timeline */
  const after = useRef(new Map<string, (media: any | null) => void>());

  const pump = useCallback(() => {
    while (running.current < concurrency && queue.current.length) {
      const f = queue.current.shift()!;
      const key = fileKey(f);
      running.current++;
      uploadFile(f, projectId, (p) => setItems((u) => ({ ...u, [key]: { ...p, key } })))
        .then((media) => { setFailed((x) => x.filter((y) => fileKey(y) !== key)); const cb = after.current.get(key); after.current.delete(key); cb?.(media); })
        .catch((e) => {
          const cb = after.current.get(key); after.current.delete(key); cb?.(null);
          setFailed((x) => (x.some((y) => fileKey(y) === key) ? x : [...x, f]));
          setItems((u) => ({ ...u, [key]: { key, file: f.name, sent: u[key]?.sent || 0, total: f.size, status: "error", error: e?.message || "Upload failed" } }));
        })
        .finally(() => { running.current--; changed.current(); pump(); });
    }
  }, [projectId, concurrency]);

  const send = useCallback((files: File[], onEach?: (f: File, media: any | null) => void) => {
    const fresh = files.filter((f) => !JUNK.test(f.name));
    if (!fresh.length) return 0;
    if (onEach) for (const f of fresh) after.current.set(fileKey(f), (m) => onEach(f, m));
    setItems((u) => {
      const next = { ...u };
      for (const f of fresh) next[fileKey(f)] = { key: fileKey(f), file: f.name, sent: 0, total: f.size, status: "queued" };
      return next;
    });
    queue.current.push(...fresh);
    pump();
    return fresh.length;
  }, [pump]);

  const clearDone = useCallback(() => setItems((u) => Object.fromEntries(Object.entries(u).filter(([, v]) => v.status !== "done"))), []);
  const list = Object.values(items);
  const done = list.filter((i) => i.status === "done").length;
  const errors = list.filter((i) => i.status === "error").length;
  const active = list.length - done - errors;
  return { send, items: list, failed, retry: () => { const f = failed; setFailed([]); send(f); }, clearDone, done, errors, active, total: list.length };
}
export type Uploader = ReturnType<typeof useUploader>;
