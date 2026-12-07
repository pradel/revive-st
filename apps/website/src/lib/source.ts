import { docs } from "collections/server";
import { llms, loader } from "fumadocs-core/source";
import { lucideIconsPlugin } from "fumadocs-core/source/lucide-icons";

import { docsContentRoute, docsImageRoute, docsRoute } from "./shared";

// See https://fumadocs.dev/docs/headless/source-api for more info
export const source = loader({
  baseUrl: docsRoute,
  source: docs.toFumadocsSource(),
  plugins: [lucideIconsPlugin()],
});

export function getPageImage(page: (typeof source)["$inferPage"]) {
  const segments = [...page.slugs, "image.png"];

  return {
    segments,
    url: `${docsImageRoute}/${segments.join("/")}`,
  };
}

export function getPageMarkdownUrl(page: (typeof source)["$inferPage"]) {
  const segments = [...page.slugs, "content.md"];

  return {
    segments,
    url: `${docsContentRoute}/${segments.join("/")}`,
  };
}

/**
 * `llms.txt`, `llms-full.txt` and the Markdown of each page. With static export
 * the Markdown of a page is served at `getPageMarkdownUrl(page).url` instead of
 * the helper's `<page>.md`, see `src/app/llms.mdx/docs/[[...slug]]/route.ts`.
 */
export const docsLlms = llms(source, {
  renderPage: async (page) => `# ${page.data.title} (${page.url})

${await page.data.getText("processed")}`,
  // link to the Markdown of a page where static export writes it
  renderUrl: (item) =>
    item.url.endsWith(".md")
      ? `${docsContentRoute}${item.url.slice(docsRoute.length, -".md".length)}/content.md`
      : item.url,
  // no `<section>/llms-full.txt` files: nothing serves them
  section: () => false,
});
