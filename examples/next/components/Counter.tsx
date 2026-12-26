'use client';
import { useState } from 'react';

export function Counter({ from }: { from: number }) {
  const [n, setN] = useState(from);
  return (
    <div className="counter">
      <button type="button" onClick={() => setN(n + 1)}>
        More
      </button>
      <output>{n}</output>
      <p>How many would you like?</p>
    </div>
  );
}
