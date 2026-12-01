# @kurumera/editable — changelog

## Unreleased (next: 0.6.0)

**One media control for pictures, backgrounds and videos.** "Change image",
"Change background" and "Change video" open a small menu:

- **Choose from Media**: the store's Media library, opened by the Kurumera
  dashboard that frames the editor. The dashboard says it can do this with a
  `postMessage` hello (protocol in `src/media-host.ts`); messages are read only
  from the window's own parent, and answers are only accepted from the origin
  that said hello. Unframed (`kurumera theme dev`) the option is not shown.
- **Upload from computer**, as before, now saying why when an upload fails
  (it used to fail silently).
- Videos keep the YouTube / Vimeo link, now checked before it is used.

The menu renders into `<body>` with fixed coordinates, so a theme frame with
`overflow: hidden` can no longer clip it (0.5.1 placed the video popover below
the video, where Amber Zia's frame cut it off entirely). Its code is loaded on
first open, not in a shopper's bundle.

**A new video drops the old poster.** 0.5.1 kept the theme's placeholder poster
on the merchant's own film. A browser sizes a video by its poster until it
plays, so a wide sample card framed a portrait film, and the frame jumped to
the film's own shape on play. Now:

- A video set after this release saves `poster: ""`.
- Films saved before it are repaired as they render, with no migration: the
  theme's own poster on a film that is not the theme's own film is ignored.
  The film's first frame shows instead (`preload="metadata"`), and the frame
  has the film's shape before play.

Needs a dashboard that answers the hello (admin `themes/content`, 30 Nov 2026)
for "Choose from Media"; everything else works without it.

## 0.5.1 — 2026-11-12

`@kurumera/storefront` is now accepted from 0.9.0 up to (not including) 1.0.0,
was `^0.9.0`. For a 0.x package `^0.9.0` stops at 0.9.x, so a theme on
storefront 0.10 or 0.11 got a second, older copy of the SDK nested under this
package. Nothing here needs more than 0.9 (forwardHeaders).

## 0.5.0 — 2026-10-16

`resolveEditableContent()` now forwards the visitor's `x-forwarded-for` and
`cf-connecting-ip`, as received, on its platform call — the same change as
`@kurumera/storefront` 0.9.0's `forwardHeaders`.

It runs from the root layout on every page, and it never throws by design, so a
call the platform throttled did not fail the page: it quietly rendered without
the merchant's edited content. Without the visitor's address every page view on
a server looked like one visitor, and a single crawler was enough to cause that.

**Dependency change:** `@kurumera/storefront` is now `^0.9.0`, was `^0.3.0`. The
old range made every theme install a separate nested 0.3.x copy of the SDK just
for this package; with it, the forwarding above would have been silently
ignored. Update both packages together.
