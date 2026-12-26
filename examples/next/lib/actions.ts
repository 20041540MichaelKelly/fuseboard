'use server';

import { redirect } from 'next/navigation';

export async function subscribe(form: FormData) {
  const email = String(form.get('email'));
  redirect(`/about?welcome=${encodeURIComponent(email)}`);
}
