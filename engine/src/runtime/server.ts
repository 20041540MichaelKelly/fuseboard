// The same job as react.ts for components that are drawn on the server, where there are no hooks to lean on.
import { createElement, type ComponentType, type ReactNode } from 'react';
import { fault, isOutage, on } from './runtime.js';
import { Slot, type GateInfo, type Pick } from './react.js';

type Draw = (props: Record<string, unknown>) => ReactNode | Promise<ReactNode>;

// Frameworks throw to redirect, to say "not found" and to wait. Those are messages, not crashes.
const isMessage = (e: unknown): boolean => !!e && typeof e === 'object' && ('digest' in e || '$$typeof' in e || typeof (e as PromiseLike<unknown>).then === 'function');

export function server(props: Record<string, unknown>, picks: Pick[], was: ComponentType | null, gate: GateInfo | null): ReactNode | Promise<ReactNode> {
  if (gate && !on(gate.id)) return createElement(Slot, { id: gate.id, sign: gate.sign });
  const up = picks.filter(([id]) => on(id));
  const wrap = (body: ReactNode): ReactNode => (gate ? createElement(Slot, { id: gate.id, sign: gate.sign }, body) : body);
  const draw = (n: number): ReactNode | Promise<ReactNode> => {
    const [id, version] = up[n] ?? [null, was];
    if (!version) return null;
    if (typeof version !== 'function') return createElement(version, props);
    const failed = (e: unknown): ReactNode | Promise<ReactNode> => {
      if (isMessage(e)) throw e;
      // New code that crashed: this visitor gets the version from before it, and it counts towards a trip.
      if (id && !isOutage(e) && e instanceof Error && /^(Type|Reference|Range)Error$/.test(e.name)) { fault(id, e); return draw(n + 1); }
      if (gate && !gate.sign) { console.error(`[fuseboard] ${gate.id} failed and was left out of the page:`, e); return null; }
      throw e;
    };
    try {
      const r = (version as unknown as Draw)(props);
      return r instanceof Promise ? r.catch(failed) : r;
    } catch (e) { return failed(e); }
  };
  const r = draw(0);
  return r instanceof Promise ? r.then(wrap) : wrap(r);
}

/** For a component used on both sides. It may use hooks, so it is drawn by React rather than called. */
export function either(props: Record<string, unknown>, picks: Pick[], was: ComponentType | null, gate: GateInfo | null): ReactNode {
  if (gate && !on(gate.id)) return createElement(Slot, { id: gate.id, sign: gate.sign });
  const pick = picks.find(([id]) => on(id));
  const Shown = pick ? pick[1] : was as ComponentType<Record<string, unknown>> | null;
  const body = Shown ? createElement(Shown, props) : null;
  return gate ? createElement(Slot, { id: gate.id, sign: gate.sign }, body) : body;
}
