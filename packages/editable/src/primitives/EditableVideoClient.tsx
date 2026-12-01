"use client";
import { useEditableField } from "../useEditableField.js";
import { editableClassName } from "../chrome.js";
import { MediaChange } from "./MediaChange.js";
import { posterFor, toEmbedSrc, type EditableVideoValue } from "./videoField.js";

export interface EditableVideoClientProps {
  field: string;
  defaultValue: EditableVideoValue;
  className?: string;
  autoPlay?: boolean;
  loop?: boolean;
  muted?: boolean;
  controls?: boolean;
}

function detectProvider(src: string): EditableVideoValue["provider"] {
  if (/youtu\.?be/.test(src)) return "youtube";
  if (/vimeo\.com/.test(src)) return "vimeo";
  return "file";
}

export function EditableVideoClient({ field, defaultValue, className, autoPlay, loop, muted, controls = true }: EditableVideoClientProps) {
  const { value, setValue, status, retry } = useEditableField<EditableVideoValue>(field, defaultValue, { type: "video" });

  // A new video never keeps the old one's poster: the theme's placeholder
  // poster sat over the merchant's own film until it was played. "" (not
  // undefined) so the saved value says "no poster" and the theme's default
  // is not put back.
  const use = (src: string, provider: EditableVideoValue["provider"]) => setValue({ src, poster: "", provider });

  return (
    <span className="kurumera-editable-video" style={{ position: "relative", display: "inline-block" }}>
      {value.provider === "file" ? (
        <video
          src={value.src}
          poster={posterFor(value, defaultValue)}
          preload="metadata"
          className={editableClassName(className, status)}
          autoPlay={autoPlay}
          loop={loop}
          muted={muted}
          controls={controls}
          playsInline
          data-kurumera-field={field}
          title={status === "error" ? "Couldn't save — click to retry" : undefined}
          onClick={status === "error" ? () => retry() : undefined}
        />
      ) : (
        <iframe
          src={toEmbedSrc(value.provider, value.src)}
          className={editableClassName(className, status)}
          title="Video"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
          data-kurumera-field={field}
        />
      )}
      <MediaChange
        kind="VIDEO"
        label="Change video"
        className="kurumera-editable-video__change"
        onPicked={(src) => use(src, "file")}
        link={{
          value: value.provider !== "file" ? value.src : "",
          onCommit: (src) => use(src, detectProvider(src)),
        }}
      />
    </span>
  );
}
