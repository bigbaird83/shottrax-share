/**
 * Publish one finished course card to the Worker (PUT /course-card/v1/{id}).
 *
 *   COURSE_CARD_WRITE_KEY=<key> node scripts/course-card-put.mjs <courseId> <card.json> [workerUrl]
 *
 * The write key comes only from the COURSE_CARD_WRITE_KEY environment variable.
 * It is never taken from argv, never printed, and never put in an error message.
 * The Worker URL defaults to COURSE_CARD_WORKER_URL.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export async function putCourseCard({ workerUrl, courseId, card, key, fetchImpl = fetch }) {
  if (typeof key !== 'string' || key.length < 32) {
    throw new Error('COURSE_CARD_WRITE_KEY is not set (or is under 32 characters)');
  }
  const base = String(workerUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('worker URL is missing');
  const response = await fetchImpl(`${base}/course-card/v1/${encodeURIComponent(courseId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Course-Card-Key': key },
    body: JSON.stringify(card),
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

async function main() {
  const [courseId, file, url] = process.argv.slice(2);
  if (!courseId || !file) {
    console.error('usage: COURSE_CARD_WRITE_KEY=... node scripts/course-card-put.mjs <courseId> <card.json> [workerUrl]');
    process.exit(2);
  }
  const result = await putCourseCard({
    workerUrl: url || process.env.COURSE_CARD_WORKER_URL,
    courseId,
    card: JSON.parse(readFileSync(file, 'utf8')),
    key: process.env.COURSE_CARD_WRITE_KEY,
  });
  console.log(`${result.status} ${JSON.stringify(result.body)}`);
  if (result.status !== 200) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'failed');
    process.exit(1);
  });
}
