// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// Authored records can be imported from elsewhere, so their Markdown is not
// trusted to load anything. Every place that draws one (Memory, Journal, the
// editor's record, history and preview) uses review mode: an image shows its
// address instead of loading, raw HTML shows as written, and a link shows
// where it leads. Nothing in a record makes the browser fetch a resource.

import { renderMarkdown } from "../../lib/markdown.js";

export function renderAuthoredMarkdown(markdown) {
  return renderMarkdown(markdown, { review: true });
}
