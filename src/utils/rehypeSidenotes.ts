type Node = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
};

const getStringProp = (node: Node, key: string): string | undefined => {
  const val = node.properties?.[key];
  return typeof val === "string" ? val : undefined;
};

const hasProp = (node: Node, key: string): boolean =>
  node.properties != null &&
  key in node.properties &&
  node.properties[key] !== false &&
  node.properties[key] !== undefined;

const hasClass = (node: Node, name: string): boolean => {
  const cls = node.properties?.className;
  if (Array.isArray(cls)) return cls.includes(name);
  if (typeof cls === "string") return cls.split(/\s+/).includes(name);
  return false;
};

const stripIdsAndBackrefs = (nodes: Node[]): Node[] => {
  const result: Node[] = [];
  for (const node of nodes) {
    if (
      node.type === "element" &&
      node.tagName === "a" &&
      hasProp(node, "dataFootnoteBackref")
    ) {
      continue;
    }
    const copy: Node = { ...node };
    if (copy.properties) {
      const nextProps = { ...copy.properties };
      delete nextProps.id;
      copy.properties = nextProps;
    }
    if (copy.children) {
      copy.children = stripIdsAndBackrefs(copy.children);
    }
    result.push(copy);
  }
  // Drop trailing whitespace left behind after removing the backref link.
  while (result.length > 0) {
    const last = result[result.length - 1];
    if (last.type === "text" && /^\s*$/.test(last.value ?? "")) {
      result.pop();
    } else if (last.type === "text" && last.value) {
      last.value = last.value.replace(/\s+$/, "");
      break;
    } else {
      break;
    }
  }
  return result;
};

/**
 * Extracts inline phrasing nodes from a footnote `<li>`. Returns `null` when
 * the footnote holds block elements other than `<p>` (lists, code blocks,
 * tables), so complex footnotes remain in the bottom footnotes section.
 */
const extractSidenoteInline = (li: Node): Node[] | null => {
  const paragraphs: Node[] = [];
  for (const child of li.children ?? []) {
    if (child.type === "text" && /^\s*$/.test(child.value ?? "")) continue;
    if (child.type === "element" && child.tagName === "p") {
      paragraphs.push(child);
    } else {
      return null;
    }
  }
  if (paragraphs.length === 0) return null;

  const out: Node[] = [];
  paragraphs.forEach((p, idx) => {
    if (idx > 0) {
      out.push({
        type: "element",
        tagName: "span",
        properties: { className: ["sidenote-break"], ariaHidden: "true" },
        children: [],
      });
    }
    out.push(...stripIdsAndBackrefs(p.children ?? []));
  });
  return out;
};

const getTextContent = (node: Node): string => {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(getTextContent).join("");
};

/**
 * Copies standard GFM footnotes into inline `<span class="sidenote">` elements
 * directly after each superscript reference so desktop viewports (`>= 78rem`)
 * can float citations into the right margin (Tufte / Distill style) with 0 JS.
 * Narrow screens keep the standard bottom `<section data-footnotes>` list.
 */
export function rehypeSidenotes() {
  return (tree: Node) => {
    const footnoteSection = (tree.children ?? []).find(
      n =>
        n.type === "element" &&
        n.tagName === "section" &&
        hasProp(n, "dataFootnotes")
    );
    if (!footnoteSection) return;

    const ol = (footnoteSection.children ?? []).find(
      n => n.type === "element" && n.tagName === "ol"
    );
    if (!ol) return;

    const noteMap = new Map<string, Node[]>();
    const allIds: string[] = [];

    for (const li of ol.children ?? []) {
      if (li.type !== "element" || li.tagName !== "li") continue;
      const id = getStringProp(li, "id");
      if (!id) continue;
      allIds.push(id);
      const inline = extractSidenoteInline(li);
      if (inline) noteMap.set(id, inline);
    }
    if (noteMap.size === 0) return;

    const hoistedIds = new Set<string>();
    const unhoistedIds = new Set<string>();

    const walk = (node: Node, insideRestricted: boolean) => {
      if (!node.children || node === footnoteSection) return;

      const nextRestricted =
        insideRestricted ||
        (node.type === "element" &&
          (node.tagName === "table" ||
            node.tagName === "figcaption" ||
            hasClass(node, "wide") ||
            hasClass(node, "full")));

      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        if (child.type === "element" && child.tagName === "sup") {
          const refLink = (child.children ?? []).find(
            c =>
              c.type === "element" &&
              c.tagName === "a" &&
              hasProp(c, "dataFootnoteRef")
          );
          const href = refLink ? getStringProp(refLink, "href") : undefined;
          if (refLink && href?.startsWith("#")) {
            const targetId = href.slice(1);
            const content = noteMap.get(targetId);
            if (content && !nextRestricted) {
              const label = getTextContent(refLink).trim();
              const sidenote: Node = {
                type: "element",
                tagName: "span",
                properties: {
                  className: ["sidenote"],
                  role: "note",
                  dataSidenoteFor: targetId,
                },
                children: [
                  {
                    type: "element",
                    tagName: "sup",
                    properties: {
                      className: ["sidenote-number"],
                      ariaHidden: "true",
                    },
                    children: [{ type: "text", value: label }],
                  },
                  { type: "text", value: " " },
                  ...structuredClone(content),
                ],
              };
              node.children.splice(i + 1, 0, sidenote);
              hoistedIds.add(targetId);
              i += 1;
              continue;
            } else {
              unhoistedIds.add(targetId);
            }
          }
        }
        walk(child, nextRestricted);
      }
    };

    walk(tree, false);

    // Hide the bottom footnote list on desktop only when every footnote has
    // a margin sidenote, so complex or table-nested footnotes stay reachable.
    const allHoisted =
      allIds.length > 0 &&
      unhoistedIds.size === 0 &&
      allIds.every(id => hoistedIds.has(id));
    if (allHoisted) {
      footnoteSection.properties = {
        ...footnoteSection.properties,
        dataAllSidenotes: "true",
      };
    }
  };
}
