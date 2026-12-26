import { redirect } from 'next/navigation';
import { Counter } from '@/components/Counter';

async function find(form: FormData) {
  'use server';
  redirect(`/products/${form.get('id')}`);
}

export default function AboutPage() {
  return (
    <main>
      <h1>About us</h1>
      <Counter from={1} />
      <form action={find}>
        <input name="id" aria-label="Product number" />
        <button>Find it</button>
      </form>
    </main>
  );
}
