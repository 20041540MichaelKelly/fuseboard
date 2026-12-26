import { notFound } from 'next/navigation';

export async function getReviews(id: string): Promise<string[]> {
  if (id === 'missing') notFound();
  const res = await fetch(`${process.env.REVIEWS_URL}/reviews/${id}`, { cache: 'no-store' });
  if (!res.ok) throw new Error('Reviews answered ' + res.status);
  return res.json();
}
