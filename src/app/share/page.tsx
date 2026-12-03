import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

/**
 * PWA Web Share Target endpoint (`/share`).
 * Receives shared `title`, `text`, and `url` from Android's native Share Sheet
 * and redirects straight into af-rsch Research (`/?q=...`).
 */
export default async function ShareTargetPage({
  searchParams,
}: {
  searchParams: Promise<{ title?: string; text?: string; url?: string }>;
}) {
  const params = await searchParams;
  const parts = [params.title, params.text, params.url]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean);

  // Deduplicate if Android puts the URL in both `text` and `url`
  const uniqueParts: string[] = [];
  for (const p of parts) {
    if (!uniqueParts.some((u) => u.includes(p))) {
      uniqueParts.push(p);
    }
  }

  const combined = uniqueParts.join(' — ');
  if (!combined) {
    redirect('/');
  }

  const prompt =
    params.url && uniqueParts.length === 1
      ? `Analyze and summarize this link: ${params.url}`
      : combined;

  redirect(`/?q=${encodeURIComponent(prompt)}`);
}
