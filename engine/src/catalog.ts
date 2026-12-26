// Packages that mean "this code leans on somebody else". Anything not listed is found by its web address instead.
export interface Known { name: string; does: string; store?: boolean }

const S = (name: string, does: string): Known => ({ name, does });
const D = (name: string, does: string): Known => ({ name, does, store: true });

const PACKAGES: [RegExp, Known][] = [
  [/^stripe$|^@stripe\//, S('Stripe', 'card payments')],
  [/^@paypal\//, S('PayPal', 'payments')],
  [/^braintree/, S('Braintree', 'card payments')],
  [/^@adyen\//, S('Adyen', 'card payments')],
  [/^square$/, S('Square', 'card payments')],
  [/^@sendgrid\//, S('SendGrid', 'email')],
  [/^resend$/, S('Resend', 'email')],
  [/^postmark$/, S('Postmark', 'email')],
  [/^mailgun/, S('Mailgun', 'email')],
  [/^nodemailer$/, S('Mail server', 'email')],
  [/^@aws-sdk\/client-ses/, S('Amazon SES', 'email')],
  [/^twilio$/, S('Twilio', 'texts and calls')],
  [/^@slack\//, S('Slack', 'team messages')],
  [/^openai$|^@ai-sdk\/openai/, S('OpenAI', 'AI')],
  [/^@anthropic-ai\/|^@ai-sdk\/anthropic/, S('Anthropic', 'AI')],
  [/^@google\/(generative-ai|genai)|^@ai-sdk\/google/, S('Google Gemini', 'AI')],
  [/^cohere-ai$/, S('Cohere', 'AI')],
  [/^algoliasearch|^@algolia\//, S('Algolia', 'search')],
  [/^@elastic\/elasticsearch|^@opensearch-project\//, S('Elasticsearch', 'search')],
  [/^typesense$/, S('Typesense', 'search')],
  [/^meilisearch$/, S('Meilisearch', 'search')],
  [/^@googlemaps\/|^@react-google-maps\//, S('Google Maps', 'maps')],
  [/^mapbox-gl$|^@mapbox\//, S('Mapbox', 'maps')],
  [/^posthog-/, S('PostHog', 'usage tracking')],
  [/^mixpanel/, S('Mixpanel', 'usage tracking')],
  [/^@segment\//, S('Segment', 'usage tracking')],
  [/^@amplitude\//, S('Amplitude', 'usage tracking')],
  [/^@sentry\//, S('Sentry', 'error tracking')],
  [/^dd-trace$|^hot-shots$|^@datadog\//, S('Datadog', 'monitoring')],
  [/^@aws-sdk\/client-s3|^@aws-sdk\/lib-storage|^@aws-sdk\/s3/, D('Amazon S3', 'file storage')],
  [/^@google-cloud\/storage$/, D('Google Cloud Storage', 'file storage')],
  [/^@azure\/storage-blob$/, D('Azure Blob Storage', 'file storage')],
  [/^cloudinary$/, S('Cloudinary', 'images')],
  [/^@auth0\//, S('Auth0', 'signing in')],
  [/^@clerk\//, S('Clerk', 'signing in')],
  [/^@okta\//, S('Okta', 'signing in')],
  [/^@octokit\//, S('GitHub', 'code hosting')],
  [/^@notionhq\//, S('Notion', 'documents')],
  [/^@linear\/sdk$/, S('Linear', 'issue tracking')],
  [/^@hubspot\//, S('HubSpot', 'customer records')],
  [/^jsforce$/, S('Salesforce', 'customer records')],
  [/^@prisma\/client$|(^|\/)generated\/prisma/, D('Database', 'your data')],
  [/^(pg|postgres|@neondatabase\/serverless|@vercel\/postgres)$/, D('Database', 'your data')],
  [/^(mysql2?|better-sqlite3|sqlite3?|mssql|oracledb)(\/|$)/, D('Database', 'your data')],
  [/^(drizzle-orm|kysely|typeorm|sequelize|sequelize-typescript|knex|@mikro-orm\/core)(\/|$)/, D('Database', 'your data')],
  [/^(mongoose|mongodb)$/, D('Database', 'your data')],
  [/^@supabase\//, D('Supabase', 'your data')],
  [/^firebase(-admin)?(\/|$)|^@firebase\//, D('Firebase', 'your data')],
  [/^(ioredis|redis|@upstash\/redis|@vercel\/kv)$/, D('Redis', 'fast storage')],
  [/^(bullmq|bull|bee-queue|agenda|pg-boss)$/, D('Job queue', 'work waiting to be done')],
  [/^(kafkajs|amqplib|@aws-sdk\/client-sqs|@google-cloud\/pubsub|nats)$/, D('Message queue', 'work waiting to be done')],
];

const HOSTS: [RegExp, Known][] = [
  [/stripe\.com$/, S('Stripe', 'card payments')],
  [/paypal\.com$/, S('PayPal', 'payments')],
  [/openai\.com$/, S('OpenAI', 'AI')],
  [/anthropic\.com$/, S('Anthropic', 'AI')],
  [/generativelanguage\.googleapis\.com$/, S('Google Gemini', 'AI')],
  [/maps\.googleapis\.com$/, S('Google Maps', 'maps')],
  [/googleapis\.com$|accounts\.google\.com$/, S('Google', 'Google services')],
  [/slack\.com$/, S('Slack', 'team messages')],
  [/github(usercontent)?\.com$/, S('GitHub', 'code hosting')],
  [/sendgrid\.com$/, S('SendGrid', 'email')],
  [/resend\.com$/, S('Resend', 'email')],
  [/twilio\.com$/, S('Twilio', 'texts and calls')],
  [/algolia\.net$|algolianet\.com$/, S('Algolia', 'search')],
  [/hubapi\.com$/, S('HubSpot', 'customer records')],
  [/graph\.microsoft\.com$|login\.microsoftonline\.com$/, S('Microsoft', 'Microsoft services')],
];

export const knownPackage = (spec: string): Known | null => PACKAGES.find(([re]) => re.test(spec))?.[1] ?? null;

/** Turns a web address into the name of whoever answers it. */
export function knownHost(host: string): Known | null {
  if (/^(localhost$|127\.|0\.0\.0\.0$|\[::1\]$)|\.(localhost|local|internal|test)$/.test(host)) return null;
  const known = HOSTS.find(([re]) => re.test(host))?.[1];
  if (known) return known;
  const parts = host.split('.');
  const main = parts.length > 1 ? parts[parts.length - (/^(co|com|org|net|gov|ac)$/.test(parts.at(-2) ?? '') && parts.length > 2 ? 3 : 2)]! : host;
  return S(words(main), 'an outside service');
}

/** "getOrderHistory" -> "Get order history" */
export function words(s: string): string {
  const w = s.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/[-_.]+/g, ' ').trim().split(/\s+/)
    .map((x) => (/^[A-Z\d]{2,}$/.test(x) ? x : x.toLowerCase())).join(' ');
  return w ? w[0]!.toUpperCase() + w.slice(1) : s;
}
