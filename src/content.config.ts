import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

/**
 * Posts live in persona/posts/<slug>/index.md with their images beside
 * them. The folder name becomes the URL: /writing/<slug>/.
 */
const writing = defineCollection({
  loader: glob({ pattern: '*/index.md', base: `${process.env.PERSONA_DIR ?? './persona'}/posts` }),
  schema: z.object({
    title: z.string(),
    date: z.coerce.date(),
    description: z.string(),
    // Where the post used to live, so the old URL can redirect here.
    legacyPath: z.string().optional(),
  }),
});

export const collections = { writing };
