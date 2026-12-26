import { Reviews } from '@/components/Reviews';
import { Counter } from '@/components/Counter';

export default async function ProductPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <main>
      <h1>Product {id}</h1>
      <Counter from={3} />
      <Reviews id={id} />
      <footer>End of page</footer>
    </main>
  );
}
