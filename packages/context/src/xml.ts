import type { ContentPart, ImageContentPart } from '@cahciua/contracts';

export type XmlAttrs = Record<string, string | number | boolean | undefined>;

export interface XmlElement {
  readonly kind: 'xml_element';
  readonly tag: string;
  readonly attrs?: XmlAttrs;
  readonly children: readonly XmlChild[];
  /** Multi-line block layout (`<tag>\n...\n</tag>`) vs inline (`<b>...</b>`). */
  readonly block?: boolean;
  /** `'html'` renders boolean attrs without `="true"`; `'html-void'` omits closing slash (e.g. `<hr>`). */
  readonly syntax?: 'xml' | 'html' | 'html-void';
}

export interface XmlFragment {
  readonly kind: 'xml_fragment';
  readonly children: readonly XmlChild[];
}

export type XmlChild = string | XmlElement | XmlFragment | ImageContentPart | null | undefined | false;

export const escapeXml = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

export const escapeTextContent = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

const formatAttrs = (attrs: XmlAttrs | undefined, syntax: 'xml' | 'html' | 'html-void'): string => {
  if (!attrs) return '';
  let out = '';
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (value === true) {
      out += syntax === 'xml' ? ` ${key}="true"` : ` ${key}`;
    } else {
      out += ` ${key}="${escapeXml(String(value))}"`;
    }
  }
  return out;
};

export const el = (
  tag: string,
  attrs?: XmlAttrs | null,
  children?: readonly XmlChild[] | XmlChild,
  options?: { block?: boolean; syntax?: 'xml' | 'html' | 'html-void' },
): XmlElement => {
  const childList: XmlChild[] = children === undefined || children === null || children === false
    ? []
    : Array.isArray(children)
      ? [...children]
      : [children];
  return {
    kind: 'xml_element',
    tag,
    ...(attrs ? { attrs } : {}),
    children: childList,
    ...(options?.block ? { block: true } : {}),
    ...(options?.syntax ? { syntax: options.syntax } : {}),
  };
};

export const frag = (children: readonly XmlChild[]): XmlFragment => ({
  kind: 'xml_fragment',
  children: [...children],
});

const pushText = (out: ContentPart[], text: string): void => {
  if (text.length === 0) return;
  const prev = out.at(-1);
  if (prev?.kind === 'text')
    out[out.length - 1] = { kind: 'text', text: prev.text + text };
  else
    out.push({ kind: 'text', text });
};

const hasRenderableChild = (child: XmlChild): boolean => {
  if (child === null || child === undefined || child === false) return false;
  if (typeof child === 'string') return child.length > 0;
  if (child.kind === 'xml_fragment') return child.children.some(hasRenderableChild);
  return true;
};

const serializeNode = (node: XmlChild, out: ContentPart[]): void => {
  if (node === null || node === undefined || node === false) return;
  if (typeof node === 'string') {
    pushText(out, escapeTextContent(node));
    return;
  }
  if (node.kind === 'image') {
    out.push(node);
    return;
  }
  if (node.kind === 'xml_fragment') {
    for (const child of node.children) serializeNode(child, out);
    return;
  }

  const syntax = node.syntax ?? 'xml';
  const attrStr = formatAttrs(node.attrs, syntax);

  if (syntax === 'html-void') {
    pushText(out, `<${node.tag}${attrStr}>`);
    return;
  }

  const activeChildren = node.children.filter(hasRenderableChild);
  if (activeChildren.length === 0) {
    if (syntax === 'xml')
      pushText(out, `<${node.tag}${attrStr}/>`);
    else
      pushText(out, `<${node.tag}${attrStr}></${node.tag}>`);
    return;
  }

  if (node.block) {
    pushText(out, `<${node.tag}${attrStr}>\n`);
    for (let i = 0; i < activeChildren.length; i++) {
      if (i > 0) pushText(out, '\n');
      serializeNode(activeChildren[i]!, out);
    }
    pushText(out, `\n</${node.tag}>`);
    return;
  }

  pushText(out, `<${node.tag}${attrStr}>`);
  for (const child of activeChildren)
    serializeNode(child, out);
  pushText(out, `</${node.tag}>`);
};

/** Pure generic XML serializer emitting coalesced text and inline `ImageContentPart` nodes verbatim. */
export const renderXmlParts = (nodes: readonly XmlChild[] | XmlChild): ContentPart[] => {
  const out: ContentPart[] = [];
  const list = Array.isArray(nodes) ? nodes : [nodes];
  for (const node of list) serializeNode(node, out);
  return out;
};

/** Renders text-only XML (throws if an `ImageContentPart` is encountered). */
export const renderXmlText = (nodes: readonly XmlChild[] | XmlChild): string => {
  const parts = renderXmlParts(nodes);
  let out = '';
  for (const part of parts) {
    if (part.kind === 'image')
      throw new Error('renderXmlText encountered an ImageContentPart; use renderXmlParts for multimodal XML');
    out += part.text;
  }
  return out;
};
