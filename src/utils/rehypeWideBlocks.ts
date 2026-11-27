type Node = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
};

const MARKER = /^\s*<!--\s*(wide|full)\s*-->\s*$/i;

const addClass = (node: Node, cls: string) => {
  const props = (node.properties ??= {});
  const current = props.className;
  if (Array.isArray(current)) {
    if (!current.includes(cls)) current.push(cls);
  } else if (typeof current === "string" && current.trim()) {
    const list = current.trim().split(/\s+/);
    if (!list.includes(cls)) list.push(cls);
    props.className = list;
  } else {
    props.className = [cls];
  }
};

/**
 * Turns a standalone `<!-- wide -->` or `<!-- full -->` Markdown comment into
 * a `.wide` or `.full` class on the following block element (table wrapper,
 * figure/image paragraph, code block), so authors can break wide tables and
 * figures out of the 42 rem prose column without writing raw HTML.
 */
export function rehypeWideBlocks() {
  const walk = (node: Node) => {
    if (!node.children) return;
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      const match =
        child.type === "raw" && typeof child.value === "string"
          ? MARKER.exec(child.value)
          : child.type === "comment" &&
              typeof child.value === "string" &&
              /^\s*(wide|full)\s*$/i.test(child.value)
            ? [child.value, child.value.trim()]
            : null;

      if (match) {
        const cls = match[1].toLowerCase();
        let nextIdx = i + 1;
        while (
          nextIdx < node.children.length &&
          node.children[nextIdx].type === "text" &&
          /^\s*$/.test(node.children[nextIdx].value ?? "")
        ) {
          nextIdx += 1;
        }
        const target = node.children[nextIdx];
        if (target && target.type === "element") {
          addClass(target, cls);
          node.children.splice(i, 1);
          i -= 1;
          continue;
        }
      }
      walk(child);
    }
  };
  return walk;
}
