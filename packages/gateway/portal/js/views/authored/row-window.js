// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// A long record list draws its first rows and more as the reader scrolls to
// the end, so a few thousand records stay quick to filter and to draw.

import { html } from "htm/preact";
import { useEffect, useState } from "preact/hooks";

import { LoadMore } from "../../components/load-more.js";

const ROW_WINDOW_STEP = 200;

/**
 * The rows to draw now, and the footer that draws more. A new `filterKey`
 * starts again from the first rows.
 */
export function useRowWindow(rows, filterKey) {
  const [limit, setLimit] = useState(ROW_WINDOW_STEP);
  useEffect(() => setLimit(ROW_WINDOW_STEP), [filterKey]);
  const more = rows.length > limit
    ? html`<${LoadMore} hasMore=${true} className="authored-row-more"
        onLoadMore=${() => setLimit((value) => value + ROW_WINDOW_STEP)} />`
    : null;
  return { visible: rows.length > limit ? rows.slice(0, limit) : rows, more };
}
