'use client';
// Draws whichever version of a component is switched on, live. If one crashes, only that part of the page goes.
import { Component, createElement, Fragment, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { on, subscribe, trip, version } from './runtime.js';

type Drawn = ComponentType<Record<string, unknown>> | null;
export type Pick = [id: string, version: Drawn];
export interface GateInfo { id: string; sign: boolean }

class Fuse extends Component<{ id: string; children?: ReactNode }, { blown: boolean }> {
  override state = { blown: false };
  static getDerivedStateFromError(): { blown: boolean } { return { blown: true }; }
  override componentDidCatch(e: unknown): void { trip(this.props.id, e); }
  override render(): ReactNode { return this.state.blown ? null : this.props.children; }
}

export const closedSign = (): ReactNode => createElement('p', { role: 'status', 'data-fuse-closed': '', style: { padding: '3rem 1rem', textAlign: 'center' } }, 'This page is closed for the moment. Please try again later.');

// The page a server sent may have been drawn with something off, even hours ago from a cache.
// It carries a small mark saying so, and the browser starts from what is really on the page.
const FIRST = -1;
const inBrowser = typeof document !== 'undefined';
const markedOff = (id: string): boolean => !!document.querySelector(`template[data-fuse-off="${id}"]`);

function useSwitches(): { is: (id: string) => boolean; marks: () => ReactNode } {
  const starting = useSyncExternalStore(subscribe, version, () => FIRST) === FIRST;
  const off = new Set<string>();
  const is = (id: string): boolean => { const yes = starting && inBrowser ? !markedOff(id) : on(id); if (!yes) off.add(id); return yes; };
  return { is, marks: () => (starting && off.size ? [...off].map((id) => createElement('template', { key: id, 'data-fuse-off': id })) : null) };
}

export function slot(props: Record<string, unknown>, picks: Pick[], was: Drawn, _watch: string[], remount: string[], gate: GateInfo | null): ReactNode {
  const { is, marks } = useSwitches();
  let body: ReactNode = null;
  if (gate && !is(gate.id)) body = gate.sign ? closedSign() : null;
  else {
    const pick = picks.find(([id]) => is(id));
    const Shown = pick ? pick[1] : was;
    const key = remount.map((id) => +is(id)).join('');
    if (Shown) {
      body = createElement(Shown, key ? { ...props, key } : props);
      if (pick) body = createElement(Fuse, { key: pick[0], id: pick[0] }, body);
      if (gate && !gate.sign) body = createElement(Fuse, { key: gate.id, id: gate.id }, body);
    }
  }
  return createElement(Fragment, null, marks(), body);
}

/** Wraps something a server has already drawn, so it can still be switched off in the browser. */
export function Slot({ id, sign, children }: { id: string; sign?: boolean; children?: ReactNode }): ReactNode {
  const { is, marks } = useSwitches();
  return createElement(Fragment, null, marks(), !is(id) ? (sign ? closedSign() : null) : sign ? children : createElement(Fuse, { id }, children));
}

/** Class components keep their identity, so they only need telling to draw again. */
export function watch(instance: Component): true {
  const ref = new WeakRef(instance);
  const stop = subscribe(() => { const it = ref.deref(); if (it) it.forceUpdate(); else stop(); });
  return true;
}
