"use client";
import { useSyncExternalStore } from "react";

/**
 * The editor host bridge: lets a media control inside the edit-mode iframe
 * ask the Kurumera dashboard that frames it to open the store's Media
 * library, and hands back the file the merchant picked.
 *
 * Protocol (all messages carry `v: 1`):
 *   iframe → parent  kurumera:editor-ready              (on start; carries nothing)
 *   parent → iframe  kurumera:editor-host { media }      (the host can pick media)
 *   iframe → parent  kurumera:media-pick  { id, kind }   kind: "IMAGE" | "VIDEO"
 *   parent → iframe  kurumera:media-picked { id, url, alt? } | kurumera:media-cancel { id }
 *
 * Trust: only messages whose `source` is this window's own parent are read,
 * and after the host has introduced itself, only from the origin it spoke
 * from. Requests go to that origin, never "*". A returned URL must be
 * http(s). Nothing secret crosses: the edit token never leaves the URL the
 * dashboard itself put in the iframe.
 *
 * Outside an iframe, or framed by something that never says hello (a theme
 * running under `kurumera theme dev`), `useMediaHost()` stays false and the
 * controls offer only upload and link, as before.
 */

export interface PickedMedia {
  url: string;
  alt?: string;
}

type Kind = "IMAGE" | "VIDEO";

let hostOrigin: string | null = null;
let started = false;
const listeners = new Set<() => void>();
const pending = new Map<string, (picked: PickedMedia | null) => void>();

function onMessage(e: MessageEvent) {
  if (typeof window === "undefined" || e.source !== window.parent) return;
  const d = e.data as Record<string, unknown> | null;
  if (!d || typeof d !== "object" || d.v !== 1 || typeof d.type !== "string") return;

  if (d.type === "kurumera:editor-host") {
    const next = d.media === true ? e.origin : null;
    if (next !== hostOrigin) {
      hostOrigin = next;
      listeners.forEach((fn) => fn());
    }
    return;
  }
  if (!hostOrigin || e.origin !== hostOrigin || typeof d.id !== "string") return;
  const done = pending.get(d.id);
  if (!done) return;
  if (d.type === "kurumera:media-picked") {
    pending.delete(d.id);
    const url = typeof d.url === "string" && /^https?:\/\//i.test(d.url) ? d.url : "";
    done(url ? { url, alt: typeof d.alt === "string" ? d.alt : undefined } : null);
  } else if (d.type === "kurumera:media-cancel") {
    pending.delete(d.id);
    done(null);
  }
}

/** Called once by <EditableProvider> in edit mode. Safe to call again. */
export function startMediaHostBridge(): void {
  if (started || typeof window === "undefined" || window.parent === window) return;
  started = true;
  window.addEventListener("message", onMessage);
  // Says only "I'm here": the host answers with editor-host if it can pick.
  window.parent.postMessage({ type: "kurumera:editor-ready", v: 1 }, "*");
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** true once the framing dashboard has said it can open its Media library. */
export function useMediaHost(): boolean {
  return useSyncExternalStore(subscribe, () => hostOrigin !== null, () => false);
}

/** Opens the dashboard's Media library; resolves with the pick, or null when
 *  the merchant closed it without choosing. */
export function pickFromMediaLibrary(kind: Kind): Promise<PickedMedia | null> {
  const origin = hostOrigin;
  if (!origin || typeof window === "undefined") return Promise.resolve(null);
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    window.parent.postMessage({ type: "kurumera:media-pick", v: 1, id, kind }, origin);
  });
}
