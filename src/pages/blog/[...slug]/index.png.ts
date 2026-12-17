import { readFile } from "node:fs/promises";
import path from "node:path";
import type { APIRoute } from "astro";
import { experimental_getFontFileURL, fontData } from "astro:assets";
import { getCollection, type CollectionEntry } from "astro:content";
import satori from "satori";
import sharp from "sharp";
import config from "@/config";
import { getFontPathByWeight } from "@/utils/getFontPathByWeight";
import { getPostSlug } from "@/utils/getPostPaths";
import { getTranslation } from "@/utils/getTranslation";

const OG_WIDTH = 1200;
const OG_HEIGHT = 630;
const THUMB_MAX_WIDTH = 1120;
const THUMB_MAX_HEIGHT = 560;
// 4x the 72 dpi SVG default so 640x400 vector diagrams downsample crisply.
const SVG_DENSITY = 288;

async function resolveThumbnailPath(postFilePath: string): Promise<string> {
  const source = await readFile(postFilePath, "utf8");
  const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  const rawThumbnail = frontmatter
    ?.match(/^thumbnail:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m)?.[1]
    ?.trim();

  if (!rawThumbnail) {
    throw new Error(`Could not resolve thumbnail path from ${postFilePath}`);
  }

  return path.resolve(path.dirname(postFilePath), rawThumbnail);
}

async function renderThumbnailOg(thumbnailPath: string): Promise<Buffer> {
  const input = await readFile(thumbnailPath);
  const options = thumbnailPath.endsWith(".svg")
    ? { density: SVG_DENSITY }
    : undefined;

  const rendered = await sharp(input, options)
    .resize(THUMB_MAX_WIDTH, THUMB_MAX_HEIGHT, { fit: "inside" })
    .png()
    .toBuffer();

  const { data } = await sharp(rendered)
    .extract({ left: 0, top: 0, width: 1, height: 1 })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return sharp({
    create: {
      width: OG_WIDTH,
      height: OG_HEIGHT,
      channels: 4,
      background: {
        r: data[0],
        g: data[1],
        b: data[2],
        alpha: data[3] / 255,
      },
    },
  })
    .composite([{ input: rendered, gravity: "center" }])
    .png()
    .toBuffer();
}

type RouteProps = {
  post: CollectionEntry<"blog">;
  thumbnailSourceFilePath?: string;
};

export async function getStaticPaths() {
  if (!config.features.dynamicOgImage) {
    return [];
  }

  const allPosts = await getCollection("blog");
  const posts = allPosts.filter(({ data }) => !data.draft && !data.ogImage);

  return posts.map(post => {
    const translation = post.data.thumbnail
      ? undefined
      : getTranslation(post, allPosts);
    const thumbnailSource = post.data.thumbnail
      ? post
      : translation?.data.thumbnail
        ? translation
        : undefined;

    if (thumbnailSource && !thumbnailSource.filePath) {
      throw new Error(
        `Missing filePath for blog entry "${thumbnailSource.id}".`
      );
    }

    return {
      params: { slug: getPostSlug(post.id, post.filePath) },
      props: {
        post,
        thumbnailSourceFilePath: thumbnailSource?.filePath,
      } satisfies RouteProps,
    };
  });
}

export const GET: APIRoute = async ({ props, url }) => {
  if (!config.features.dynamicOgImage) {
    return new Response(null, { status: 404, statusText: "Not found" });
  }

  const { post, thumbnailSourceFilePath } = props as RouteProps;

  if (thumbnailSourceFilePath) {
    const thumbnailPath = await resolveThumbnailPath(thumbnailSourceFilePath);
    const pngBuffer = await renderThumbnailOg(thumbnailPath);

    return new Response(new Uint8Array(pngBuffer), {
      headers: { "Content-Type": "image/png" },
    });
  }

  const fonts = fontData["--font-archivo-og"];
  const regularFontPath = getFontPathByWeight(fonts, 400);
  const boldFontPath = getFontPathByWeight(fonts, 700);

  if (regularFontPath === undefined || boldFontPath === undefined) {
    throw new Error("Cannot find the font path.");
  }

  const [regularData, boldData] = await Promise.all([
    fetch(experimental_getFontFileURL(regularFontPath, url)).then(res =>
      res.arrayBuffer()
    ),
    fetch(experimental_getFontFileURL(boldFontPath, url)).then(res =>
      res.arrayBuffer()
    ),
  ]);

  const svg = await satori(
    {
      type: "div",
      props: {
        style: {
          background: "#fefbfb",
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        },
        children: [
          {
            type: "div",
            props: {
              style: {
                position: "absolute",
                top: "-1px",
                right: "-1px",
                border: "4px solid #000",
                background: "#ecebeb",
                opacity: "0.9",
                borderRadius: "4px",
                display: "flex",
                justifyContent: "center",
                margin: "2.5rem",
                width: "88%",
                height: "80%",
              },
            },
          },
          {
            type: "div",
            props: {
              style: {
                border: "4px solid #000",
                background: "#fefbfb",
                borderRadius: "4px",
                display: "flex",
                justifyContent: "center",
                margin: "2rem",
                width: "88%",
                height: "80%",
              },
              children: {
                type: "div",
                props: {
                  style: {
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    margin: "20px",
                    width: "90%",
                    height: "90%",
                  },
                  children: [
                    {
                      type: "p",
                      props: {
                        style: {
                          fontSize: 72,
                          fontWeight: "bold",
                          maxHeight: "84%",
                          overflow: "hidden",
                        },
                        children: post.data.title,
                      },
                    },
                    {
                      type: "div",
                      props: {
                        style: {
                          display: "flex",
                          justifyContent: "space-between",
                          width: "100%",
                          marginBottom: "8px",
                          fontSize: 28,
                        },
                        children: [
                          {
                            type: "span",
                            props: {
                              children: [
                                "by ",
                                {
                                  type: "span",
                                  props: {
                                    style: { color: "transparent" },
                                    children: '"',
                                  },
                                },
                                {
                                  type: "span",
                                  props: {
                                    style: {
                                      overflow: "hidden",
                                      fontWeight: "bold",
                                    },
                                    children: post.data.author,
                                  },
                                },
                              ],
                            },
                          },
                          {
                            type: "span",
                            props: {
                              style: { overflow: "hidden", fontWeight: "bold" },
                              children: config.site.title,
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
    {
      width: 1200,
      height: 630,
      embedFont: true,
      fonts: [
        {
          name: "Archivo",
          data: regularData,
          weight: 400,
          style: "normal",
        },
        {
          name: "Archivo",
          data: boldData,
          weight: 700,
          style: "normal",
        },
      ],
    }
  );

  const pngBuffer = await sharp(Buffer.from(svg)).png().toBuffer();

  return new Response(new Uint8Array(pngBuffer), {
    headers: { "Content-Type": "image/png" },
  });
};
