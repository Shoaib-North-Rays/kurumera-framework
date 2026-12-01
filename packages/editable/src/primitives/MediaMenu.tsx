"use client";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { MediaKind } from "./MediaChange.js";

export interface MediaMenuProps {
  anchor: HTMLElement;
  kind: MediaKind;
  title: string;
  canLibrary: boolean;
  busy: null | "upload" | "library";
  error: string;
  link?: { value: string; onCommit: (url: string) => void };
  onLibrary: () => void;
  onUpload: () => void;
  onLink: (url: string) => void;
  onClose: () => void;
}

const NOUN: Record<MediaKind, { many: string; files: string }> = {
  IMAGE: { many: "Pictures", files: "JPG, PNG, WebP or GIF" },
  VIDEO: { many: "Videos", files: "MP4, WebM or MOV" },
};

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

/**
 * The "change this picture / video" menu. Rendered into <body> and placed
 * with fixed coordinates from its trigger, never inside the media element:
 * themes clip their media frames (overflow: hidden), and a popover placed in
 * one was cut off entirely (Amber Zia's brand film, 30 Nov 2026).
 */
export default function MediaMenu({ anchor, kind, title, canLibrary, busy, error, link, onLibrary, onUpload, onLink, onClose }: MediaMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const linkId = useId();
  const [pos, setPos] = useState<{ top: number; left: number; side: "below" | "above" } | null>(null);
  const [linkError, setLinkError] = useState("");
  const noun = NOUN[kind];

  // Under the trigger, right edges aligned; above it when there is no room
  // below; always inside the viewport. Re-placed when its own height changes
  // (an error line, the uploading note) and while the page scrolls.
  useLayoutEffect(() => {
    function place() {
      const el = ref.current;
      if (!el) return;
      const a = anchor.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const edge = 8;
      const left = Math.min(Math.max(a.right - w, edge), Math.max(edge, window.innerWidth - w - edge));
      const below = a.bottom + 6;
      const above = a.top - 6 - h;
      const side = below + h <= window.innerHeight - edge || above < edge ? "below" : "above";
      setPos({ top: side === "below" ? below : above, left, side });
    }
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [anchor, busy, error, linkError]);

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, []);

  // Outside press and Escape close it, but not mid-upload: the file is on
  // its way and its result has to land somewhere the merchant can see.
  useEffect(() => {
    function onDown(e: PointerEvent) {
      const t = e.target as Node;
      if (busy === "upload" || ref.current?.contains(t) || anchor.contains(t)) return;
      onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape" || busy === "upload") return;
      e.stopPropagation();
      onClose();
      anchor.focus({ preventScroll: true });
    }
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, busy, onClose]);

  function submitLink(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const url = String(new FormData(e.currentTarget).get("url") ?? "").trim();
    if (!/^https?:\/\/\S+\.\S+/i.test(url)) {
      setLinkError("Paste the full link, starting with https://");
      return;
    }
    onLink(url);
  }

  const shown = error || linkError;

  return createPortal(
    <div
      ref={ref}
      className="kurumera-media-menu"
      role="dialog"
      aria-label={title}
      data-side={pos?.side ?? "below"}
      style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}
    >
      <p className="kurumera-media-menu__title">{title}</p>

      {canLibrary ? (
        <button type="button" className="kurumera-media-menu__item" onClick={onLibrary} disabled={busy !== null}>
          <span className="kurumera-media-menu__icon">
            <Icon>
              <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
              <path d="m2.5 13 4-4 3.5 3.5 2.5-2.5 5 5" />
              <circle cx="13" cy="7.5" r="1.2" />
            </Icon>
          </span>
          <span className="kurumera-media-menu__text">
            <span className="kurumera-media-menu__name">Choose from Media</span>
            <span className="kurumera-media-menu__hint">
              {busy === "library" ? "Pick one in the window that opened" : `${noun.many} already in your store`}
            </span>
          </span>
        </button>
      ) : null}

      <button type="button" className="kurumera-media-menu__item" onClick={onUpload} disabled={busy !== null}>
        <span className="kurumera-media-menu__icon">
          {busy === "upload" ? (
            <span className="kurumera-media-menu__spinner" aria-hidden="true" />
          ) : (
            <Icon>
              <path d="M10 13V3.5M6.5 7 10 3.5 13.5 7M3.5 12.5v2a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-2" />
            </Icon>
          )}
        </span>
        <span className="kurumera-media-menu__text">
          <span className="kurumera-media-menu__name">{busy === "upload" ? "Uploading…" : "Upload from computer"}</span>
          <span className="kurumera-media-menu__hint">{busy === "upload" ? "Keep this page open until it finishes" : noun.files}</span>
        </span>
      </button>

      {link ? (
        <form className="kurumera-media-menu__link" onSubmit={submitLink} noValidate>
          <label htmlFor={linkId}>Or use a YouTube or Vimeo link</label>
          <span className="kurumera-media-menu__linkrow">
            <input
              id={linkId}
              name="url"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://youtu.be/…"
              defaultValue={link.value}
              onInput={() => linkError && setLinkError("")}
              disabled={busy !== null}
            />
            <button type="submit" disabled={busy !== null}>
              Use link
            </button>
          </span>
        </form>
      ) : null}

      {shown ? (
        <p className="kurumera-media-menu__error" role="alert">
          {error ? `Couldn’t upload: ${error}` : linkError}
        </p>
      ) : null}
    </div>,
    document.body,
  );
}
