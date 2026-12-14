const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

export const escapeXml = (text: string): string =>
  text.replace(/[&<>"]/g, ch => XML_ESCAPES[ch]!);

type XmlAttrValue = string | number | boolean | undefined;
export type XmlAttrs = Record<string, XmlAttrValue>;
export type XmlChild = XmlNode | string | null | undefined | false;
type XmlElementSyntax = 'xml' | 'html' | 'html-void';

export type XmlNode =
  | { kind: 'element'; tag: string; attrs?: XmlAttrs; children: XmlChild[]; block: boolean; syntax: XmlElementSyntax }
  | { kind: 'cdata'; text: string }
  | { kind: 'fragment'; children: XmlChild[] };

const isChildArray = (value: XmlChild | readonly XmlChild[]): value is readonly XmlChild[] =>
  Array.isArray(value);

const makeElement = (
  tag: string,
  blockMode: boolean,
  attrs: XmlAttrs | null | undefined,
  children: XmlChild | readonly XmlChild[] | undefined,
  syntax: XmlElementSyntax,
): XmlNode => ({
  kind: 'element',
  tag,
  ...(attrs ? { attrs } : {}),
  children: children === undefined ? [] : isChildArray(children) ? [...children] : [children],
  block: blockMode,
  syntax,
});

export const el = (tag: string, attrs?: XmlAttrs | null, children?: XmlChild | readonly XmlChild[]): XmlNode =>
  makeElement(tag, false, attrs, children, 'xml');

export const block = (tag: string, attrs?: XmlAttrs | null, children?: XmlChild | readonly XmlChild[]): XmlNode =>
  makeElement(tag, true, attrs, children, 'xml');

export const htmlEl = (tag: string, attrs?: XmlAttrs | null, children?: XmlChild | readonly XmlChild[]): XmlNode =>
  makeElement(tag, false, attrs, children, 'html');

export const htmlBlock = (tag: string, attrs?: XmlAttrs | null, children?: XmlChild | readonly XmlChild[]): XmlNode =>
  makeElement(tag, true, attrs, children, 'html');

export const voidEl = (tag: string, attrs?: XmlAttrs | null): XmlNode =>
  makeElement(tag, false, attrs, undefined, 'html-void');

export const cdata = (text: string): XmlNode => ({ kind: 'cdata', text });

export const frag = (children: readonly XmlChild[]): XmlNode => ({ kind: 'fragment', children: [...children] });

const formatAttrs = (attrs: XmlAttrs | undefined, htmlBool: boolean): string => {
  if (!attrs) return '';
  let out = '';
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (value === true) out += htmlBool ? ` ${key}` : ` ${key}="true"`;
    else out += ` ${key}="${escapeXml(String(value))}"`;
  }
  return out;
};

const renderChild = (child: XmlChild): string => {
  if (child == null || child === false) return '';
  return typeof child === 'string' ? escapeXml(child) : renderNode(child);
};

const renderEmptyElement = (tag: string, attrStr: string, syntax: XmlElementSyntax): string => {
  switch (syntax) {
  case 'html-void':
    return `<${tag}${attrStr}>`;
  case 'html':
    return `<${tag}${attrStr}></${tag}>`;
  case 'xml':
    return `<${tag}${attrStr}/>`;
  }
};

const renderNode = (node: XmlNode): string => {
  if (node.kind === 'cdata') return `<![CDATA[${node.text.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
  if (node.kind === 'fragment') return node.children.map(renderChild).join('');
  const attrStr = formatAttrs(node.attrs, node.syntax !== 'xml');
  if (node.block) {
    const parts = node.children.map(renderChild).filter(s => s.length > 0);
    return parts.length === 0
      ? renderEmptyElement(node.tag, attrStr, node.syntax)
      : `<${node.tag}${attrStr}>\n${parts.join('\n')}\n</${node.tag}>`;
  }
  const inner = node.children.map(renderChild).join('');
  return inner.length === 0
    ? renderEmptyElement(node.tag, attrStr, node.syntax)
    : `<${node.tag}${attrStr}>${inner}</${node.tag}>`;
};

export const renderXml = (node: XmlNode | readonly XmlChild[]): string =>
  isChildArray(node) ? node.map(renderChild).join('') : renderNode(node);
