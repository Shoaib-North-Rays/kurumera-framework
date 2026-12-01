"use client";
import type { ReactNode } from "react";
import { useEditableField } from "../useEditableField.js";
import { editableClassName } from "../chrome.js";
import { MediaChange } from "./MediaChange.js";

export interface EditableBackgroundImageClientProps {
  field: string;
  defaultSrc: string;
  as: string;
  className?: string;
  children?: ReactNode;
}

export function EditableBackgroundImageClient({ field, defaultSrc, as, className, children }: EditableBackgroundImageClientProps) {
  const { value, setValue, status, retry } = useEditableField<string>(field, defaultSrc, { type: "image" });
  const As = as as any;

  return (
    <As
      className={`kurumera-editable-bg ${editableClassName(className, status)}`}
      style={{ backgroundImage: `url(${value})`, position: "relative" }}
      data-kurumera-field={field}
      title={status === "error" ? "Couldn't save — click to retry" : undefined}
    >
      {children}
      <MediaChange
        kind="IMAGE"
        label="Change background"
        className="kurumera-editable-bg__change"
        onPicked={(src) => setValue(src)}
        saveFailed={status === "error"}
        onRetrySave={retry}
      />
    </As>
  );
}
