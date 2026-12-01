"use client";
import { useEditableField } from "../useEditableField.js";
import { editableClassName } from "../chrome.js";
import { MediaChange } from "./MediaChange.js";
import type { EditableImageValue } from "./EditableImage.js";

export interface EditableImageClientProps {
  field: string;
  defaultSrc: string;
  defaultAlt?: string;
  className?: string;
  width?: number;
  height?: number;
  sizes?: string;
}

export function EditableImageClient({ field, defaultSrc, defaultAlt, className, width, height, sizes }: EditableImageClientProps) {
  const defaultValue: EditableImageValue = { src: defaultSrc, alt: defaultAlt ?? "" };
  const { value, setValue, status, retry } = useEditableField<EditableImageValue>(field, defaultValue, { type: "image" });

  return (
    <span className="kurumera-editable-image" style={{ position: "relative", display: "inline-block" }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={value.src}
        alt={value.alt}
        className={editableClassName(className, status)}
        width={width}
        height={height}
        sizes={sizes}
        data-kurumera-field={field}
        title={status === "error" ? "Couldn't save — click to retry" : undefined}
        onClick={status === "error" ? () => retry() : undefined}
      />
      <MediaChange
        kind="IMAGE"
        label="Change image"
        className="kurumera-editable-image__change"
        // A picture from Media brings its own alt text; an upload keeps the
        // one already written for this spot.
        onPicked={(src, alt) => setValue({ src, alt: alt || value.alt })}
      />
    </span>
  );
}
