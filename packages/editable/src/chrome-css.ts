/**
 * Editor chrome styles, injected by <EditableProvider> ONLY in edit mode.
 *
 * Shipping this as a real .css file would force every theme to remember an
 * import (and silently render raw browser buttons if they forgot). Injecting
 * it from the provider means it costs a shopper nothing — the provider bails
 * out of rendering it entirely when mode !== "edit" — and a theme dev has
 * zero setup.
 *
 * Every rule is namespaced under `.kurumera-editable*` and every control
 * resets the properties a host theme's own `button {}` / `input {}` rules
 * would otherwise leak in. The theme's own design must look untouched;
 * only the controls we add are ours to style.
 */
export const CHROME_CSS = `
.kurumera-edit-mode [data-kurumera-field],
.kurumera-edit-mode .kurumera-editable {
  outline: 1px dashed rgba(37,99,235,.45);
  outline-offset: 3px;
  border-radius: 2px;
  transition: outline-color .12s ease, background-color .12s ease;
}
.kurumera-edit-mode .kurumera-editable:hover {
  outline: 1px dashed rgba(37,99,235,.9);
  background-color: rgba(37,99,235,.05);
}
.kurumera-edit-mode .kurumera-editable:focus,
.kurumera-edit-mode .kurumera-editable:focus-visible {
  outline: 2px solid #2563eb;
  outline-offset: 3px;
  background-color: rgba(37,99,235,.06);
}
.kurumera-editable--saving { outline-color: #f59e0b !important; }
.kurumera-editable--saved  { outline-color: #10b981 !important; }
.kurumera-editable--error  { outline: 2px solid #ef4444 !important; cursor: pointer; }

/* ── Shared control chrome ──────────────────────────────────────────── */
.kurumera-editable-image__change,
.kurumera-editable-bg__change,
.kurumera-editable-video__change,
.kurumera-editable-linkfield__edit-link,
.kurumera-editable-section__chip button,
.kurumera-editable-repeater__chrome button,
.kurumera-editable-repeater__add,
.kurumera-editable-richtext__toolbar button,
.kurumera-editable-linkfield__popover button {
  -webkit-appearance: none; appearance: none;
  font: 600 11px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
  letter-spacing: .01em;
  padding: 5px 9px;
  margin: 0;
  border: 0;
  border-radius: 6px;
  background: #111827;
  color: #fff;
  cursor: pointer;
  box-shadow: 0 1px 3px rgba(0,0,0,.28);
  text-transform: none;
  white-space: nowrap;
  min-width: 0; min-height: 0; width: auto; height: auto;
  transition: background-color .12s ease, opacity .12s ease;
}
.kurumera-editable-image__change:hover,
.kurumera-editable-bg__change:hover,
.kurumera-editable-video__change:hover,
.kurumera-editable-linkfield__edit-link:hover,
.kurumera-editable-section__chip button:hover,
.kurumera-editable-repeater__chrome button:hover,
.kurumera-editable-repeater__add:hover,
.kurumera-editable-richtext__toolbar button:hover,
.kurumera-editable-linkfield__popover button:hover { background: #2563eb; }
.kurumera-editable-repeater__chrome button:disabled { opacity: .35; cursor: default; background: #111827; }

/* ── Media: float the control over the media, never in the layout ───── */
.kurumera-editable-image,
.kurumera-editable-video { position: relative; display: inline-block; line-height: 0; }
.kurumera-editable-image__change,
.kurumera-editable-video__change,
.kurumera-editable-bg__change {
  position: absolute; top: 8px; right: 8px; z-index: 20;
  opacity: 0; pointer-events: none;
}
/* The trigger is a soft dark pill over the media. It reads on a light or a
   dark picture (the blur carries it), and presses in when clicked. */
.kurumera-editable-media__change {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 12px 7px 10px;
  border-radius: 999px;
  font-size: 12px;
  background: rgba(17,24,39,.8);
  -webkit-backdrop-filter: blur(10px) saturate(1.4); backdrop-filter: blur(10px) saturate(1.4);
  box-shadow: 0 0 0 1px rgba(255,255,255,.14) inset, 0 4px 14px rgba(0,0,0,.22);
  transition: opacity .12s ease, background-color .12s ease, transform .12s cubic-bezier(.23,1,.32,1);
}
.kurumera-editable-media__change svg { flex: none; opacity: .9; }
.kurumera-editable-media__change:active { transform: scale(.97); }
.kurumera-editable-media__change:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
.kurumera-editable-media__change:disabled { cursor: progress; }
.kurumera-editable-media__change.is-open { opacity: 1; pointer-events: auto; background: #111827; }
.kurumera-editable-media__change.is-error { opacity: 1; pointer-events: auto; background: #b42318; }
.kurumera-editable-image:hover .kurumera-editable-image__change,
.kurumera-editable-image:focus-within .kurumera-editable-image__change,
.kurumera-editable-video:hover .kurumera-editable-video__change,
.kurumera-editable-video:focus-within .kurumera-editable-video__change,
.kurumera-editable-bg:hover .kurumera-editable-bg__change,
.kurumera-editable-bg:focus-within .kurumera-editable-bg__change { opacity: 1; pointer-events: auto; }
/* Background image: the primitive IS the theme's container, so only add
   positioning context — never change its display/layout. */
.kurumera-edit-mode .kurumera-editable-bg { position: relative; }

/* ── Section chip: floats at the top-left corner, out of flow ───────── */
.kurumera-editable-section { position: relative; }
.kurumera-editable-section__chip {
  position: absolute; top: 6px; left: 6px; z-index: 25;
  display: inline-flex; align-items: center; gap: 6px;
  padding: 3px 4px 3px 9px;
  border-radius: 999px;
  background: rgba(17,24,39,.92);
  color: #fff;
  font: 600 11px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
  box-shadow: 0 1px 4px rgba(0,0,0,.3);
  opacity: 0; pointer-events: none; transition: opacity .12s ease;
}
.kurumera-editable-section:hover .kurumera-editable-section__chip,
.kurumera-editable-section:focus-within .kurumera-editable-section__chip { opacity: 1; pointer-events: auto; }
.kurumera-editable-section__chip button { padding: 3px 8px; border-radius: 999px; background: rgba(255,255,255,.16); }

/* ── Repeater: per-item controls float top-right of each item ───────── */
.kurumera-edit-mode [data-kurumera-repeater-item] { position: relative; }
.kurumera-editable-repeater__chrome {
  position: absolute; top: 6px; right: 6px; z-index: 25;
  display: inline-flex; gap: 4px;
  opacity: 0; pointer-events: none; transition: opacity .12s ease;
}
[data-kurumera-repeater-item]:hover .kurumera-editable-repeater__chrome,
[data-kurumera-repeater-item]:focus-within .kurumera-editable-repeater__chrome { opacity: 1; pointer-events: auto; }
.kurumera-editable-repeater__chrome button { padding: 4px 7px; }
.kurumera-editable-repeater__add {
  display: inline-flex; align-items: center; margin-top: 10px;
  background: #2563eb;
}
.kurumera-editable-repeater__add:hover { background: #1d4ed8; }
.kurumera-editable-repeater__pending { padding: 12px; font: 12px system-ui; color: #6b7280; }

/* ── Rich text toolbar ──────────────────────────────────────────────── */
.kurumera-editable-richtext { position: relative; }
.kurumera-editable-richtext__toolbar {
  position: absolute; top: 0; right: 0; z-index: 25;
  transform: translateY(-115%);
  display: inline-flex; gap: 4px; padding: 4px;
  border-radius: 8px; background: rgba(17,24,39,.92);
  box-shadow: 0 2px 6px rgba(0,0,0,.3);
  opacity: 0; pointer-events: none; transition: opacity .12s ease;
}
.kurumera-editable-richtext:hover .kurumera-editable-richtext__toolbar,
.kurumera-editable-richtext:focus-within .kurumera-editable-richtext__toolbar { opacity: 1; pointer-events: auto; }
.kurumera-editable-richtext__toolbar button { background: rgba(255,255,255,.16); min-width: 26px; text-align: center; }

/* ── Link / button field ────────────────────────────────────────────── */
.kurumera-editable-linkfield { position: relative; display: inline-block; }
.kurumera-editable-linkfield__edit-link {
  position: absolute; top: -8px; right: -8px; z-index: 25;
  padding: 3px 7px;
  opacity: 0; pointer-events: none; transition: opacity .12s ease;
}
.kurumera-editable-linkfield:hover .kurumera-editable-linkfield__edit-link,
.kurumera-editable-linkfield:focus-within .kurumera-editable-linkfield__edit-link { opacity: 1; pointer-events: auto; }

/* ── Popover (link href) ────────────────────────────────────────────── */
.kurumera-editable-linkfield__popover {
  position: absolute; top: calc(100% + 8px); left: 0; z-index: 30;
  display: inline-flex; align-items: center; gap: 6px;
  padding: 8px; border-radius: 8px;
  background: #fff; border: 1px solid #e5e7eb;
  box-shadow: 0 6px 20px rgba(0,0,0,.16);
  white-space: nowrap;
}
.kurumera-editable-linkfield__popover input {
  -webkit-appearance: none; appearance: none;
  font: 12px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #111827; background: #fff;
  padding: 6px 8px; margin: 0;
  border: 1px solid #d1d5db; border-radius: 6px;
  min-width: 230px; width: auto; height: auto;
}
.kurumera-editable-linkfield__popover input:focus { outline: 2px solid #2563eb; outline-offset: -1px; border-color: #2563eb; }

/* ── Media menu (change a picture or a video) ───────────────────────────
   Lives in <body> with fixed coordinates (MediaMenu.tsx), so no theme
   frame can clip it. Every control starts from "all: unset": the rules a
   theme writes for button {} / input {} / p {} must not reach in. */
.kurumera-media-menu {
  all: unset; box-sizing: border-box;
  position: fixed; z-index: 2147483000;
  display: flex; flex-direction: column; gap: 2px;
  width: 284px; max-width: calc(100vw - 16px);
  padding: 6px;
  border-radius: 14px;
  background: #fff; color: #111827;
  box-shadow: 0 0 0 1px rgba(17,24,39,.08), 0 2px 6px rgba(17,24,39,.08), 0 16px 40px rgba(17,24,39,.2);
  font: 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
  letter-spacing: 0; text-transform: none; text-align: left;
  transform-origin: top right;
  transition: opacity .14s cubic-bezier(.23,1,.32,1), transform .14s cubic-bezier(.23,1,.32,1);
}
.kurumera-media-menu[data-side="above"] { transform-origin: bottom right; }
@starting-style {
  .kurumera-media-menu { opacity: 0; transform: scale(.96) translateY(-4px); }
  .kurumera-media-menu[data-side="above"] { transform: scale(.96) translateY(4px); }
}
.kurumera-media-menu * { box-sizing: border-box; }
.kurumera-media-menu__title {
  all: unset; display: block;
  padding: 7px 8px 5px;
  font: 600 12px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #6b7280;
}
.kurumera-media-menu__item {
  all: unset; box-sizing: border-box;
  display: flex; align-items: center; gap: 10px;
  width: 100%; padding: 8px;
  border-radius: 10px;
  cursor: pointer;
  transition: background-color .12s ease, transform .12s cubic-bezier(.23,1,.32,1);
}
@media (hover: hover) and (pointer: fine) {
  .kurumera-media-menu__item:hover:not(:disabled) { background: #f3f4f6; }
  .kurumera-media-menu__item:hover:not(:disabled) .kurumera-media-menu__icon { background: #fff; box-shadow: 0 0 0 1px rgba(17,24,39,.08); }
  .kurumera-media-menu__link button:hover:not(:disabled) { background: #2563eb; }
}
.kurumera-media-menu__item:active:not(:disabled) { transform: scale(.985); background: #eceef1; }
.kurumera-media-menu__item:focus-visible { outline: 2px solid #2563eb; outline-offset: -2px; }
.kurumera-media-menu__item:disabled { cursor: default; opacity: .55; }
.kurumera-media-menu__icon {
  flex: none; display: grid; place-items: center;
  width: 36px; height: 36px; border-radius: 9px;
  background: #f3f4f6; color: #111827;
  transition: background-color .12s ease;
}
.kurumera-media-menu__text { display: flex; flex-direction: column; min-width: 0; }
.kurumera-media-menu__name { font: 600 13px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif; color: #111827; }
.kurumera-media-menu__hint { font: 12px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif; color: #6b7280; }
.kurumera-media-menu__spinner {
  width: 16px; height: 16px; border-radius: 50%;
  border: 2px solid #d1d5db; border-top-color: #111827;
  animation: kurumera-media-spin .6s linear infinite;
}
@keyframes kurumera-media-spin { to { transform: rotate(360deg); } }
.kurumera-media-menu__link {
  all: unset; display: block;
  margin-top: 4px; padding: 10px 8px 8px;
  border-top: 1px solid #eef0f2;
}
.kurumera-media-menu__link label {
  all: unset; display: block; margin-bottom: 6px;
  font: 600 12px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif; color: #6b7280;
}
.kurumera-media-menu__linkrow { display: flex; gap: 6px; }
.kurumera-media-menu__link input {
  all: unset; box-sizing: border-box;
  flex: 1 1 auto; min-width: 0; height: 34px; padding: 0 10px;
  border-radius: 8px; box-shadow: 0 0 0 1px #d1d5db inset;
  background: #fff; color: #111827;
  font: 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
  cursor: text;
}
.kurumera-media-menu__link input::placeholder { color: #9ca3af; }
.kurumera-media-menu__link input:focus { box-shadow: 0 0 0 2px #2563eb inset; }
.kurumera-media-menu__link button {
  all: unset; box-sizing: border-box;
  flex: none; height: 34px; padding: 0 12px;
  border-radius: 8px; background: #111827; color: #fff;
  font: 600 12px/34px system-ui, -apple-system, "Segoe UI", sans-serif;
  cursor: pointer; white-space: nowrap;
  transition: background-color .12s ease, transform .12s cubic-bezier(.23,1,.32,1);
}
.kurumera-media-menu__link button:active:not(:disabled) { transform: scale(.97); }
.kurumera-media-menu__link button:focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.kurumera-media-menu__link button:disabled, .kurumera-media-menu__link input:disabled { opacity: .5; cursor: default; }
.kurumera-media-menu__error {
  all: unset; display: block;
  margin: 2px; padding: 8px 10px;
  border-radius: 8px; background: #fef3f2; color: #b42318;
  font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
  overflow-wrap: anywhere;
}

@media (prefers-reduced-motion: reduce) {
  .kurumera-editable, .kurumera-editable-section__chip, .kurumera-editable-repeater__chrome,
  .kurumera-editable-richtext__toolbar, .kurumera-editable-linkfield__edit-link,
  .kurumera-editable-image__change, .kurumera-editable-video__change, .kurumera-editable-bg__change {
    transition: none;
  }
  /* The menu still fades, but does not move. */
  .kurumera-media-menu { transition: opacity .14s ease; }
  .kurumera-media-menu__item, .kurumera-media-menu__link button { transition: none; }
}
`;
