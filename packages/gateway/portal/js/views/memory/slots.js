// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Mount points on the Memory and Journal pages for panels that arrive later
 * (scoped search, suggestions with their evidence, the automatic daily
 * journal). A panel registers a Preact component under one of the names
 * below; the page renders every registered component there with the props
 * listed, and renders nothing when none is registered. A panel that throws
 * is dropped from the page rather than taking the page down.
 *
 *   memory.search       above the Memory list         { features, onOpen(id) }
 *   memory.suggestions  above the Memory list         { features, onChanged(), onOpen(id) }
 *   memory.record       under one memory's text       { page, features, onChanged(), onOpen(id) }
 *   journal.daily       at the top of a Journal day   { day, entries, features, onChanged(), onOpen(id) }
 *
 * `features` is `memoryFeatures(capabilities)`; `onChanged` asks the page to
 * reload what it shows; `onOpen` opens an authored record's page by id. Registering adds no route, request or permission of
 * its own: a panel calls the gateway itself, under the owner's session.
 */

import { Component } from "preact";
import { html } from "htm/preact";
import { useEffect, useState } from "preact/hooks";

export const MEMORY_SLOTS = Object.freeze({
  search: "memory.search",
  suggestions: "memory.suggestions",
  record: "memory.record",
  daily: "journal.daily",
});
const NAMES = new Set(Object.values(MEMORY_SLOTS));

const registry = new Map();
const listeners = new Set();
// A stable key per component, so removing one panel never remounts another.
const keys = new WeakMap();
let nextKey = 1;

function changed() {
  for (const listener of listeners) listener();
}

/**
 * Show `component` in the named slot. Returns a function that removes it.
 * Unknown slot names and non-functions are refused, so a typo fails loudly
 * instead of mounting nowhere.
 */
export function registerMemorySlot(name, component) {
  if (!NAMES.has(name)) throw new TypeError(`Unknown memory slot: ${name}`);
  if (typeof component !== "function") throw new TypeError("A memory slot needs a component");
  const entries = registry.get(name) ?? [];
  if (!keys.has(component)) keys.set(component, nextKey++);
  if (!entries.includes(component)) registry.set(name, [...entries, component]);
  changed();
  return () => {
    const remaining = (registry.get(name) ?? []).filter((entry) => entry !== component);
    if (remaining.length) registry.set(name, remaining);
    else registry.delete(name);
    changed();
  };
}

/** The components registered in a slot, in registration order. */
export function memorySlotComponents(name) {
  return [...(registry.get(name) ?? [])];
}

class SlotBoundary extends Component {
  constructor() {
    super();
    this.state = { failed: false };
  }

  componentDidCatch() {
    this.setState({ failed: true });
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Render whatever is registered under `name`, each in its own failure boundary. */
export function MemorySlot({ name, ...props }) {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((value) => value + 1);
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, []);
  const components = memorySlotComponents(name);
  if (!components.length) return null;
  return html`<div class="memory-slot" data-slot=${name}>
    ${components.map((Panel) => html`<${SlotBoundary} key=${keys.get(Panel)}><${Panel} ...${props} /><//>`)}
  </div>`;
}
