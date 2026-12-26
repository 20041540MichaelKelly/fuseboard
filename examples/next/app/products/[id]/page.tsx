import { Reviews } from '@/components/Reviews';
import { Counter } from '@/components/Counter';
import { Subscribe } from '@/components/Subscribe';

export default async function ProductPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <main>
      <h1>Product {id}</h1>
      <Counter from={3} />
      <Reviews id={id} />
      <Subscribe />
      <footer>End of page</footer>
    </main>
  );
}
