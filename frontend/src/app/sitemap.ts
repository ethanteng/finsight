import type { MetadataRoute } from 'next';
import { ghost, getAllPosts, type GhostPost } from '@/lib/ghost';
import { listBlogTopics } from '@/lib/blog-topics';

const BASE_URL = 'https://asklinc.com';
const REDIRECTED_POSTS = new Set(['standard-tier-welcome-to-the-juggle', 'today-in-markets-money-retirement-math-in-a-4-world', 'why-ask-linc-is-not-just-chatgpt-for-your-bank', 'the-feds-stuck-in-rate-limbo-cut-or-nah']);

// Revalidate the sitemap hourly so newly published posts get picked up
export const revalidate = 3600;

type StaticRoute = {
  path: string;
  changeFrequency: MetadataRoute.Sitemap[number]['changeFrequency'];
  priority: number;
};

/**
 * Public, indexable marketing pages only.
 *
 * Deliberately EXCLUDED:
 *  - Auth/utility routes (/login, /register, /getstarted, /forgot-password,
 *    /reset-password, /verify-email, /subscribe, /payment-success, /profile) —
 *    no search value, and they dilute crawl budget.
 *  - Authenticated app routes (/app, /finances, /cash-flow, /transactions) — gated content.
 *  - /admin and /sentry-test — internal.
 *  - /privacy-policy — duplicate of /privacy, which carries the canonical.
 */
const STATIC_ROUTES: StaticRoute[] = [
  { path: '/', changeFrequency: 'weekly', priority: 1.0 },

  // Core marketing
  { path: '/features', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/demo', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/cash-flow-forecast', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/integrations', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/pricing', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/about', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/faq', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/contact', changeFrequency: 'yearly', priority: 0.4 },

  // Competitor comparisons
  { path: '/vs', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/vs/chatgpt', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/vs/origin', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/vs/portfoliopilot', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/vs/monarch', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/vs/boldin', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/vs/projectionlab', changeFrequency: 'monthly', priority: 0.8 },

  // Top-of-funnel content hubs
  { path: '/use-cases', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/use-cases/retirement', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/use-cases/portfolio-analysis', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/use-cases/home-buying', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/use-cases/family-planning', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/use-cases/career-change', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/use-cases/financial-stress-testing', changeFrequency: 'monthly', priority: 0.8 },

  { path: '/prompts', changeFrequency: 'monthly', priority: 0.8 },
  { path: '/prompts/retirement', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/prompts/portfolio-analysis', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/prompts/home-buying', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/prompts/financial-stress-testing', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/prompts/geopolitical-retirement', changeFrequency: 'monthly', priority: 0.7 },

  // Standalone tools / high-intent landing pages
  { path: '/coast-fire-calculator', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/retirement-calculator', changeFrequency: 'monthly', priority: 0.9 },

  // Evergreen answer pages (top-level routes, separate from Ghost)
  { path: '/retirement-answers', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/can-i-retire-at-55', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/can-i-retire-at-60', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/can-i-retire-with-1-million', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/can-i-retire-with-2-million', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/can-i-retire-with-3-million', changeFrequency: 'monthly', priority: 0.9 },

  // Proprietary research / evidence pages
  { path: '/research', changeFrequency: 'monthly', priority: 0.95 },
  { path: '/research/historical-retirement-outcomes', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/research/retire-55-vs-57', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/research/sequence-of-returns-risk', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/research/four-day-workweek', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/research/coast-fire-contributions', changeFrequency: 'monthly', priority: 0.9 },

  // Trust pages
  { path: '/trust', changeFrequency: 'monthly', priority: 0.9 },
  { path: '/how-we-protect-your-data', changeFrequency: 'monthly', priority: 0.7 },
  { path: '/privacy', changeFrequency: 'yearly', priority: 0.3 },
  { path: '/terms', changeFrequency: 'yearly', priority: 0.3 },

  // Blog index
  { path: '/blog', changeFrequency: 'daily', priority: 0.9 },
];

async function getBlogEntries(): Promise<MetadataRoute.Sitemap> {
  if (!ghost) {
    console.warn('[sitemap] Ghost client not configured; emitting static routes only.');
    return [];
  }

  try {
    const posts = (await ghost.posts.browse({
      limit: 10000,
      fields: 'slug,updated_at,published_at',
      order: 'published_at DESC',
    })) as GhostPost[];

    return posts
      .filter((post) => Boolean(post?.slug) && !REDIRECTED_POSTS.has(post.slug!))
      .map((post) => {
        const modified =
          (post as { updated_at?: string | null }).updated_at ??
          (post as { published_at?: string | null }).published_at ??
          null;

        return {
          url: `${BASE_URL}/blog/${post.slug}`,
          ...(modified ? { lastModified: new Date(modified) } : {}),
          changeFrequency: 'monthly' as const,
          priority: 0.7,
        };
      });
  } catch (error) {
    // Never let a Ghost outage break the sitemap — degrade to static routes.
    console.error('[sitemap] Failed to fetch Ghost posts:', error);
    return [];
  }
}

/** One entry per blog topic archive, derived from each post's primary tag. */
async function getBlogTopicEntries(): Promise<MetadataRoute.Sitemap> {
  const posts = await getAllPosts();
  const topics = listBlogTopics(posts.filter((post) => post.slug && post.title));

  return topics.map((topic) => ({
    url: `${BASE_URL}/blog/topics/${topic.slug}`,
    changeFrequency: 'weekly' as const,
    priority: 0.6,
  }));
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticEntries: MetadataRoute.Sitemap = STATIC_ROUTES.map((route) => ({
    url: `${BASE_URL}${route.path}`,
    changeFrequency: route.changeFrequency,
    priority: route.priority,
  }));

  const [blogEntries, topicEntries] = await Promise.all([
    getBlogEntries(),
    getBlogTopicEntries(),
  ]);

  return [...staticEntries, ...blogEntries, ...topicEntries];
}
