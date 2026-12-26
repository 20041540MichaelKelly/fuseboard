import { subscribe } from '@/lib/actions';

export function Subscribe() {
  return (
    <form action={subscribe}>
      <h2>Hear when it is back</h2>
      <p>One email, and then we forget your address.</p>
      <label>
        Email <input name="email" type="email" />
      </label>
      <button>Tell me</button>
    </form>
  );
}
