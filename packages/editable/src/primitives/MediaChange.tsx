"use client";
import { useRef, useState, type ChangeEvent } from "react";
import dynamic from "next/dynamic";
import { useEditableContext } from "../context.js";
import { pickFromMediaLibrary, useMediaHost } from "../media-host.js";

/** The menu itself (markup, positioning, icons) is fetched on first open, so
 * none of it sits in a shopper's bundle: only this small trigger does. */
const MediaMenu = dynamic(() => import("./MediaMenu.js"), { ssr: false });

export type MediaKind = "IMAGE" | "VIDEO";

export interface MediaChangeProps {
  kind: MediaKind;
  /** "Change image" / "Change video" / "Change background". */
  label: string;
  /** The primitive's own trigger class (positioning lives in chrome-css). */
  className: string;
  /** A file was chosen: uploaded from the computer, or picked in Media. */
  onPicked: (url: string, alt?: string) => void;
  /** Video only: the YouTube / Vimeo link path. */
  link?: { value: string; onCommit: (url: string) => void };
  /** The field's last save failed: the trigger becomes "Retry save". */
  saveFailed?: boolean;
  onRetrySave?: () => void;
}

const ACCEPT: Record<MediaKind, string> = {
  IMAGE: "image/*",
  VIDEO: "video/mp4,video/webm,video/quicktime",
};

/** What went wrong, in the server's own words when it gave any. */
function reason(e: unknown): string {
  const any = e as { message?: unknown; body?: { error?: unknown; detail?: unknown } } | null;
  const said = any?.body?.error ?? any?.body?.detail ?? any?.message;
  // The browser's own words for a dropped connection ("Failed to fetch",
  // "NetworkError when attempting…", "Load failed") mean nothing to a merchant.
  if (typeof said === "string" && /failed to fetch|networkerror|load failed/i.test(said)) {
    return "the connection dropped. Check it and try again.";
  }
  return typeof said === "string" && said.trim() ? said.trim().slice(0, 180) : "The upload did not go through.";
}

/**
 * The one "change this picture / video" control every media primitive uses.
 *
 * Inside the Kurumera dashboard it opens a small menu: choose from the
 * store's Media library, or upload from the computer (and, for a video, use
 * a YouTube / Vimeo link). Where no dashboard is listening (`kurumera theme
 * dev`) a picture goes straight to the file dialog, as it always did.
 */
export function MediaChange({ kind, label, className, onPicked, link, saveFailed, onRetrySave }: MediaChangeProps) {
  const { uploadMedia } = useEditableContext();
  const canLibrary = useMediaHost();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<null | "upload" | "library">(null);
  const [error, setError] = useState("");
  const hasMenu = canLibrary || !!link;

  async function handleFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy("upload");
    setError("");
    try {
      const uploaded = await uploadMedia(file, file.name, kind === "VIDEO" ? { contentType: "VIDEO" } : undefined);
      if (!uploaded.url) throw new Error("The upload finished without a file address.");
      onPicked(uploaded.url);
      setOpen(false);
    } catch (err) {
      // Nothing was set, so no broken state is left behind: say why, and
      // leave the menu open to try again.
      setError(reason(err));
    } finally {
      setBusy(null);
    }
  }

  async function chooseFromLibrary() {
    setBusy("library");
    setError("");
    const picked = await pickFromMediaLibrary(kind);
    setBusy(null);
    if (!picked) return;
    onPicked(picked.url, picked.alt);
    setOpen(false);
  }

  function onTrigger() {
    if (saveFailed && onRetrySave) return onRetrySave();
    if (!hasMenu) return inputRef.current?.click();
    setOpen((v) => !v);
  }

  const text = saveFailed
    ? "Retry save"
    : busy === "upload"
      ? "Uploading…"
      : error && !open
        ? "Couldn’t upload. Try again"
        : label;

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`kurumera-editable-media__change ${className}${open ? " is-open" : ""}${error && !open ? " is-error" : ""}`}
        contentEditable={false}
        aria-haspopup={hasMenu ? "dialog" : undefined}
        aria-expanded={hasMenu ? open : undefined}
        title={error && !open ? error : undefined}
        onClick={onTrigger}
        disabled={busy === "upload" && !open}
      >
        <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2.5 6.5a5.5 5.5 0 0 1 9.6-2.9L13.5 5M13.5 2v3h-3M13.5 9.5a5.5 5.5 0 0 1-9.6 2.9L2.5 11M2.5 14v-3h3" />
        </svg>
        {text}
      </button>
      <input ref={inputRef} type="file" accept={ACCEPT[kind]} hidden onChange={handleFile} />
      {open && buttonRef.current ? (
        <MediaMenu
          anchor={buttonRef.current}
          kind={kind}
          title={label}
          canLibrary={canLibrary}
          busy={busy}
          error={error}
          link={link}
          onLibrary={chooseFromLibrary}
          onUpload={() => inputRef.current?.click()}
          onLink={(url) => {
            link?.onCommit(url);
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
