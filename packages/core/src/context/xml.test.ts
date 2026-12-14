import { describe, expect, it } from 'vitest';

import { block, cdata, el, escapeXml, frag, htmlBlock, htmlEl, renderXml, voidEl } from './xml';

describe('xml serializer', () => {
  it('escapes XML special characters and renders typed attributes cleanly', () => {
    expect(escapeXml('a & <b> "c"')).toBe('a &amp; &lt;b&gt; &quot;c&quot;');
    expect(renderXml(el('tag', {
      id: '1&2',
      count: 42,
      active: true,
      disabled: false,
      missing: undefined,
    }))).toBe('<tag id="1&amp;2" count="42" active="true"/>');
    expect(renderXml(htmlEl('td'))).toBe('<td></td>');
    expect(renderXml(htmlBlock('details', { open: true }))).toBe('<details open></details>');
    expect(renderXml(voidEl('hr'))).toBe('<hr>');
  });

  it('renders inline elements, fragments, block elements, and CDATA sections', () => {
    expect(renderXml(el('b', null, ['hi ', el('i', null, '<world>')]))).toBe('<b>hi <i>&lt;world&gt;</i></b>');
    expect(renderXml([el('b', null, 'a'), ' & ', el('i', null, 'b')])).toBe('<b>a</b> &amp; <i>b</i>');
    expect(renderXml(block('message', { id: '1' }, [
      null,
      false,
      undefined,
      '',
      el('in-reply-to', { id: '0' }),
      frag(['hello ', el('b', null, 'world')]),
    ]))).toBe([
      '<message id="1">',
      '<in-reply-to id="0"/>',
      'hello <b>world</b>',
      '</message>',
    ].join('\n'));
    expect(renderXml(block('empty', { deleted: true }, [null, false, '']))).toBe('<empty deleted="true"/>');
    expect(renderXml(el('args', null, cdata('a]]>b]]>c')))).toBe('<args><![CDATA[a]]]]><![CDATA[>b]]]]><![CDATA[>c]]></args>');
  });
});
