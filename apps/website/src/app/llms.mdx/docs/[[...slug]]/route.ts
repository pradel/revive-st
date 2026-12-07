import { notFound } from "next/navigation";

import { docsRoute } from "@/lib/shared";
import { docsLlms } from "@/lib/source";

export const revalidate = false;

// `/llms.mdx/docs/<slug>/content.md` serves the helper's `/docs/<slug>.md`
export async function GET(
  _req: Request,
  { params }: RouteContext<"/llms.mdx/docs/[[...slug]]">,
) {
  const { slug = [] } = await params;
  if (slug.at(-1) !== "content.md") {
    notFound();
  }

  const path = [docsRoute, ...slug.slice(0, -1)].join("/");
  return (await docsLlms.serve(`${path}.md`)) ?? notFound();
}

export async function generateStaticParams() {
  const files = await docsLlms.files();

  return files
    .filter((file) => file.startsWith(docsRoute) && file.endsWith(".md"))
    .map((file) => ({
      slug: [
        ...file
          .slice(docsRoute.length, -".md".length)
          .split("/")
          .filter(Boolean),
        "content.md",
      ],
    }));
}
