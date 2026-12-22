import { BLOG_POSTS, SITE_URL } from '@/data/blog-posts';
import { ALL_SERVICE_SLUGS } from '@/data/services-data';

// Bump when page content actually changes — a lastmod that always says "now" is ignored by Google.
const PAGES_UPDATED = new Date('2026-12-21');

export default function sitemap() {
  const staticRoutes = [
    {
      url: SITE_URL,
      lastModified: PAGES_UPDATED,
      changeFrequency: 'weekly',
      priority: 1.0,
    },
    {
      url: `${SITE_URL}/services`,
      lastModified: PAGES_UPDATED,
      changeFrequency: 'monthly',
      priority: 0.95,
    },
    {
      url: `${SITE_URL}/blog`,
      lastModified: PAGES_UPDATED,
      changeFrequency: 'weekly',
      priority: 0.9,
    },
    {
      url: `${SITE_URL}/contact`,
      lastModified: PAGES_UPDATED,
      changeFrequency: 'monthly',
      priority: 0.85,
    },
    {
      url: `${SITE_URL}/faq`,
      lastModified: PAGES_UPDATED,
      changeFrequency: 'monthly',
      priority: 0.75,
    },
    {
      url: `${SITE_URL}/pricing`,
      lastModified: PAGES_UPDATED,
      changeFrequency: 'monthly',
      priority: 0.9,
    },
  ];

  const serviceDetailRoutes = ALL_SERVICE_SLUGS.map((slug) => ({
    url: `${SITE_URL}/services/${slug}`,
    lastModified: PAGES_UPDATED,
    changeFrequency: 'monthly',
    priority: 0.88,
  }));

  const blogRoutes = BLOG_POSTS.map((post) => ({
    url: `${SITE_URL}/blog/${post.slug}`,
    lastModified: new Date(post.date),
    changeFrequency: 'monthly',
    priority: 0.7,
  }));

  return [...staticRoutes, ...serviceDetailRoutes, ...blogRoutes];
}
