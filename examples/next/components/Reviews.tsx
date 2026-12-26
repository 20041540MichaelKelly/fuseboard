import { getReviews } from '@/lib/reviews';

export async function Reviews({ id }: { id: string }) {
  const reviews = await getReviews(id);
  return (
    <section>
      <h2>Reviews</h2>
      <ul>
        {reviews.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
    </section>
  );
}
