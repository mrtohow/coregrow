"use client";
import { useCallback, useEffect, useRef, useState } from "react";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000") + "/api/v1";

export class ApiError extends Error {
  status: number;
  details: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function messageFrom(body: any, status: number): string {
  if (!body) return `Request failed (${status})`;
  const d = body.detail;
  if (typeof d === "string") {
    if (body.errors?.length) return d + ": " + body.errors.map((e: any) => `${e.field} ${e.message}`).join("; ");
    return d;
  }
  if (d?.message) return d.message;
  if (Array.isArray(d)) return d.map((e: any) => e.msg || JSON.stringify(e)).join("; ");
  return `Request failed (${status})`;
}

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  const res = await fetch(API_URL + path, {
    credentials: "include",
    ...rest,
    headers: { ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...(headers || {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    if (res.status === 401 && typeof window !== "undefined" && !path.startsWith("/auth/")) {
      window.location.href = "/login?next=" + encodeURIComponent(window.location.pathname);
    }
    throw new ApiError(res.status, messageFrom(body, res.status), body?.detail);
  }
  return body as T;
}

/** Fetch + optional polling. Polling pauses while the tab is hidden. */
export function useApi<T = any>(path: string | null, opts: { poll?: number | ((d: T | undefined) => number | false) } = {}) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState<boolean>(!!path);
  const pollRef = useRef(opts.poll);
  pollRef.current = opts.poll;

  const load = useCallback(async () => {
    if (!path) return;
    try {
      const d = await api<T>(path);
      setData(d);
      setError(null);
      return d;
    } catch (e: any) {
      setError(e instanceof ApiError ? e : new ApiError(0, "Cannot reach the Coregrow server. Is the backend running?"));
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    if (!path) return;
    setLoading(true);
    let timer: any;
    let stopped = false;
    const tick = async () => {
      const d = await load();
      const p = pollRef.current;
      const ms = typeof p === "function" ? p(d as T) : p;
      if (!stopped && ms) timer = setTimeout(() => (document.hidden ? tick() : tick()), ms);
    };
    tick();
    return () => { stopped = true; clearTimeout(timer); };
  }, [path, load]);

  return { data, error, loading, reload: load, setData };
}
