/**
 * Pure helpers shared by EditableVideo (Server Component, imports
 * `resolveEditableContent` → `next/headers`) and EditableVideoClient (a
 * "use client" leaf). Deliberately kept in their OWN module with zero
 * server-only imports: a "use client" file importing even one VALUE
 * (non-type-only) export from EditableVideo.tsx would pull that whole
 * module — including its `next/headers` import — into the client bundle
 * graph and fail the build. `import type` alone gets erased at compile
 * time and would have been safe, but `toEmbedSrc` is a real function, so
 * this split is required, not just tidy.
 */
export type VideoProvider = "file" | "youtube" | "vimeo";

export interface EditableVideoValue {
  src: string;
  poster?: string;
  provider: VideoProvider;
}

function extractYouTubeId(src: string): string | null {
  const m = /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([a-zA-Z0-9_-]{6,})/.exec(src);
  return m ? m[1] : null;
}

function extractVimeoId(src: string): string | null {
  const m = /vimeo\.com\/(?:video\/)?(\d+)/.exec(src);
  return m ? m[1] : null;
}

/**
 * The poster to show, or undefined for none.
 *
 * Up to 0.5.1 a merchant's new video kept the poster already on the field,
 * which was usually the theme's sample poster. Saved values still carry it.
 * A browser sizes a <video> by its poster until it plays, so a wide sample
 * card framed a portrait film, and the frame jumped to the film's real
 * shape on play (Amber Zia's brand film, 1 Dec 2026). The theme's own
 * poster on a film that is not the theme's own film is that leftover:
 * show the film's first frame instead.
 */
export function posterFor(value: EditableVideoValue, defaults: EditableVideoValue): string | undefined {
  if (!value.poster) return undefined;
  if (value.poster === defaults.poster && value.src !== defaults.src) return undefined;
  return value.poster;
}

/** Resolves a merchant-pasted URL (or bare id) to an embeddable iframe src. */
export function toEmbedSrc(provider: "youtube" | "vimeo", src: string): string {
  if (provider === "youtube") {
    return `https://www.youtube-nocookie.com/embed/${extractYouTubeId(src) ?? src}`;
  }
  return `https://player.vimeo.com/video/${extractVimeoId(src) ?? src}`;
}
