import { describe, expect, it } from 'vitest';

import { prepareTelegramCaptionHtml, prepareTelegramHtml, splitTelegramPlainHtml } from './html';

describe('prepareTelegramHtml', () => {
  it('passes through canonical plain tags and normalizes outbound aliases in plain mode', () => {
    const input = [
      '<b>b</b> <strong>strong</strong>',
      '<i>i</i> <em>em</em>',
      '<u>u</u> <ins>ins</ins>',
      '<s>s</s> <del>del</del> <strike>strike</strike>',
      '<spoiler>sp1</spoiler> <tg-spoiler>sp2</tg-spoiler> <span class="tg-spoiler">sp3</span>',
      '<a href="https://example.com/?a=1&b=2">docs</a>',
      '<blockquote expandable>line 1\nline 2</blockquote>',
    ].join('\n');

    const res = prepareTelegramHtml(input);
    expect(res.mode).toBe('plain');
    expect(res.mentionUserIds).toEqual([]);
    expect(res.html).toBe([
      '<b>b</b> <b>strong</b>',
      '<i>i</i> <i>em</i>',
      '<u>u</u> <u>ins</u>',
      '<s>s</s> <s>del</s> <s>strike</s>',
      '<tg-spoiler>sp1</tg-spoiler> <tg-spoiler>sp2</tg-spoiler> <tg-spoiler>sp3</tg-spoiler>',
      '<a href="https://example.com/?a=1&amp;b=2">docs</a>',
      '<blockquote expandable>line 1\nline 2</blockquote>',
    ].join('\n'));
  });

  it('escapes unknown tags, bare angle brackets, prototype names, and non-spoiler spans while preserving valid entities', () => {
    const res = prepareTelegramHtml(
      'Vec<String> & if (a <b && c> d) <foo>bar</foo> <constructor>baz</constructor> <span class="red">x</span> <a>nohref</a> &lt;kept&gt; &#60; &#x3E;',
    );
    expect(res.mode).toBe('plain');
    expect(res.html).toBe(
      'Vec&lt;String&gt; &amp; if (a &lt;b &amp;&amp; c&gt; d) &lt;foo&gt;bar&lt;/foo&gt; &lt;constructor&gt;baz&lt;/constructor&gt; &lt;span class="red"&gt;x&lt;/span&gt; &lt;a&gt;nohref&lt;/a&gt; &lt;kept&gt; &lt; &gt;',
    );
    expect(res.plainText).toBe(
      'Vec<String> & if (a <b && c> d) <foo>bar</foo> <constructor>baz</constructor> <span class="red">x</span> <a>nohref</a> <kept> < >',
    );

    const trailingLt = prepareTelegramHtml('hello<');
    expect(trailingLt.mode).toBe('plain');
    expect(trailingLt.html).toBe('hello&lt;');
    expect(trailingLt.plainText).toBe('hello<');
  });

  it('normalizes <pre lang> and <pre><code class="language-..."> and auto-escapes raw code content', () => {
    const langAttr = prepareTelegramHtml('<pre lang="ts">const ok = a < b && c > d;</pre>');
    expect(langAttr.mode).toBe('plain');
    expect(langAttr.html).toBe('<pre><code class="language-ts">const ok = a &lt; b &amp;&amp; c &gt; d;</code></pre>');
    expect(langAttr.plainText).toBe('const ok = a < b && c > d;');

    const codeClass = prepareTelegramHtml('<pre><code class="language-py">x < y &amp; z</code></pre>');
    expect(codeClass.mode).toBe('plain');
    expect(codeClass.html).toBe('<pre><code class="language-py">x &lt; y &amp; z</code></pre>');
    expect(codeClass.plainText).toBe('x < y & z');

    const inlineCode = prepareTelegramHtml('Run <code>a < b && c > d &lt;e&gt;</code> now');
    expect(inlineCode.mode).toBe('plain');
    expect(inlineCode.html).toBe('Run <code>a &lt; b &amp;&amp; c &gt; d &lt;e&gt;</code> now');
    expect(inlineCode.plainText).toBe('Run a < b && c > d <e> now');

    const unclosedRaw = prepareTelegramHtml('mentioning <code> tag in prose');
    expect(unclosedRaw.mode).toBe('plain');
    expect(unclosedRaw.html).toBe('mentioning &lt;code&gt; tag in prose');
  });

  it('extracts deduplicated tg://user?id=... mention IDs and link URLs in order', () => {
    const res = prepareTelegramHtml(
      'Hi <a href="tg://user?id=123">Alice</a>, <a href="https://example.com">link</a>, <a href="tg://user?id=456">Bob</a>, <a href="tg://user?id=123">Alice again</a>, <a href="https://example.com">dup</a>',
    );
    expect(res.mode).toBe('plain');
    expect(res.mentionUserIds).toEqual(['123', '456']);
    expect(res.linkUrls).toEqual(['https://example.com']);
    expect(res.plainText).toBe('Hi Alice, link, Bob, Alice again, dup');
  });

  it('routes rich-only tags into Rich mode with paragraph/br conversion while preserving pre and math-block newlines', () => {
    const input = [
      '<h1>Report</h1>',
      '',
      'Line 1',
      'Line 2 with <math>x < y & z</math> and <mark>hi</mark><sub>2</sub><sup>n</sup>',
      '',
      'Second paragraph',
      '',
      '<math-block>',
      'a & b \\\\',
      'c < d',
      '</math-block>',
      '',
      '<pre lang="ts">',
      'if (a < b) {',
      '',
      '  return c;',
      '}',
      '</pre>',
      '',
      '<blockquote>Quote line 1',
      'Quote line 2</blockquote>',
      '',
      '<table bordered>',
      '  <caption>Scores</caption>',
      '  <thead>',
      '    <tr><th>Name</th><th align="right">Val</th></tr>',
      '  </thead>',
      '  <tbody>',
      '    <tr><td>A</td><td colspan="2" align="right">10</td></tr>',
      '  </tbody>',
      '</table>',
      '',
      '<ol start="3" reversed>',
      '  <li>first</li>',
      '  <li>second</li>',
      '</ol>',
      '',
      '<details open>',
      '  <summary>More</summary>',
      '  Hidden 1',
      '  Hidden 2',
      '</details>',
      '',
      '<hr>',
      '<footer>Footer note</footer>',
      '<aside>Side note</aside>',
    ].join('\n');

    const res = prepareTelegramHtml(input);
    expect(res.mode).toBe('rich');
    expect(res.html).toContain('<h1>Report</h1>');
    expect(res.html).toContain('<p>Line 1<br>Line 2 with <tg-math>x &lt; y &amp; z</tg-math> and <mark>hi</mark><sub>2</sub><sup>n</sup></p>');
    expect(res.html).toContain('<p>Second paragraph</p>');
    expect(res.html).toContain('<tg-math-block>\na &amp; b \\\\\nc &lt; d\n</tg-math-block>');
    expect(res.html).toContain('<pre><code class="language-ts">\nif (a &lt; b) {\n\n  return c;\n}\n</code></pre>');
    expect(res.html).toContain('<blockquote>Quote line 1<br>Quote line 2</blockquote>');
    expect(res.html).toContain('<table bordered><caption>Scores</caption><tr><th>Name</th><th align="right">Val</th></tr><tr><td>A</td><td colspan="2" align="right">10</td></tr></table>');
    expect(res.html).toContain('<ol start="3" reversed><li>first</li><li>second</li></ol>');
    expect(res.html).toContain('<details open><summary>More</summary><p>  Hidden 1<br>  Hidden 2</p></details>');
    expect(res.html).toContain('<hr><footer>Footer note</footer><aside>Side note</aside>');
    expect(res.plainText).toContain('Scores\nName | Val\nA | 10');
  });

  it('accepts <tg-math> and <tg-math-block> aliases directly', () => {
    const res = prepareTelegramHtml('Inline <tg-math>a < b</tg-math>\n\n<tg-math-block>x + y</tg-math-block>');
    expect(res.mode).toBe('rich');
    expect(res.html).toBe('<p>Inline <tg-math>a &lt; b</tg-math></p><tg-math-block>x + y</tg-math-block>');
  });

  it('preserves inter-sibling whitespace in <details> and nested list structure in plainText', () => {
    const noSummary = prepareTelegramHtml('<details><b>Hello</b> <i>world</i></details>');
    expect(noSummary.html).toBe('<details><p><b>Hello</b> <i>world</i></p></details>');
    expect(noSummary.plainText).toBe('Hello world');

    const bodyBeforeSummary = prepareTelegramHtml('<details><b>a</b> <summary>s</summary>b</details>');
    expect(bodyBeforeSummary.html).toBe('<details><summary>s</summary><p><b>a</b> b</p></details>');
    expect(bodyBeforeSummary.plainText).toBe('s\na b');

    const nestedList = prepareTelegramHtml('<ul><li>a</li><ul><li>b</li><li>c</li></ul></ul>');
    expect(nestedList.plainText).toBe('a\nb\nc');
  });
});

describe('prepareTelegramCaptionHtml', () => {
  it('keeps plain HTML captions verbatim without Rich mode', () => {
    const res = prepareTelegramCaptionHtml('Look at <b>this</b> <a href="tg://user?id=99">friend</a>!');
    expect(res).toEqual({
      html: 'Look at <b>this</b> <a href="tg://user?id=99">friend</a>!',
      mentionUserIds: ['99'],
    });
  });

  it('preserves <pre>/<math-block> blank lines, <details> spaces, and direct <tr> inline tags when degrading captions', () => {
    expect(prepareTelegramCaptionHtml('<h2>Code</h2>\n<pre>a\n\n\nb</pre>').html).toBe('<b>Code</b>\n<pre>a\n\n\nb</pre>');
    expect(prepareTelegramCaptionHtml('<h2>Code</h2>\n\n\n<math-block>a\n\n\nb</math-block>').html).toBe('<b>Code</b>\n\n<pre>a\n\n\nb</pre>');
    expect(prepareTelegramCaptionHtml('<details><b>Hello</b> <i>world</i></details>').html).toBe('<b>Hello</b> <i>world</i>');
    expect(prepareTelegramCaptionHtml('<table><tr><b>bold</b><td>val</td></tr></table>').html).toBe('<b>bold</b> | val');
  });

  it('degrades rich-only tags smoothly into plain Telegram HTML', () => {
    const input = [
      '<h2>Summary</h2>',
      'Formula <math>a < b</math> with <mark>focus</mark> H<sub>2</sub>O x<sup>2</sup>',
      '<math-block>E = mc^2</math-block>',
      '<ul><li>alpha<ul><li>nested</li></ul></li><li>beta</li></ul>',
      '<ol start="5"><li>five</li><li>six</li></ol>',
      '<table><caption>Data</caption><tr><th>K</th><th>V</th></tr><tr><td>a</td><td>1</td></tr></table>',
      '<details><summary>Toggle</summary>Inside</details>',
      '<hr>',
      '<footer>End</footer>',
    ].join('\n');

    const res = prepareTelegramCaptionHtml(input);
    expect(res.html).toBe([
      '<b>Summary</b>',
      'Formula <code>a &lt; b</code> with focus H2O x2',
      '<pre>E = mc^2</pre>',
      '• alpha',
      '  • nested',
      '• beta',
      '5. five',
      '6. six',
      '<b>Data</b>',
      'K | V',
      'a | 1',
      '<b>Toggle</b>',
      'Inside',
      '———',
      'End',
    ].join('\n'));
  });
});

describe('splitTelegramPlainHtml', () => {
  it('returns input verbatim when decoded plain text fits within maxChars', () => {
    const html = '<b>hello &amp; world</b>';
    expect(splitTelegramPlainHtml(html, 13)).toEqual([html]);
  });

  it('splits along paragraph, line, and grapheme boundaries while closing and reopening formatting tags', () => {
    expect(splitTelegramPlainHtml('<b><i>alpha\n\nbeta</i></b>', 8)).toEqual([
      '<b><i>alpha</i></b>',
      '<b><i>beta</i></b>',
    ]);

    expect(splitTelegramPlainHtml('<pre><code class="language-ts">line1\nline2\nline3</code></pre>', 10)).toEqual([
      '<pre><code class="language-ts">line1</code></pre>',
      '<pre><code class="language-ts">line2</code></pre>',
      '<pre><code class="language-ts">line3</code></pre>',
    ]);

    expect(splitTelegramPlainHtml('<a href="https://example.com/?a=1&amp;b=2">hello\nworld</a>', 7)).toEqual([
      '<a href="https://example.com/?a=1&amp;b=2">hello</a>',
      '<a href="https://example.com/?a=1&amp;b=2">world</a>',
    ]);

    const family = '👨‍👩‍👧‍👦';
    expect(splitTelegramPlainHtml(`<b>${family}${family}</b>`, 14)).toEqual([
      `<b>${family}</b>`,
      `<b>${family}</b>`,
    ]);

    // Single grapheme longer than maxChars caps at a well-formed UTF-16 boundary <= maxChars.
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const capped = splitTelegramPlainHtml(`${family}ok`, 4);
    expect(capped.every(chunk => chunk.length <= 4 && !loneSurrogate.test(chunk))).toBe(true);
    expect(capped.join('')).toBe(`${family}ok`);

    // Leading paragraph breaks and whitespace-only slices are dropped so Telegram never sees MESSAGE_EMPTY.
    expect(splitTelegramPlainHtml('<b>\n\nalphab\n\n   \n\nbeta</b>', 6)).toEqual([
      '<b>alphab</b>',
      '<b>beta</b>',
    ]);

    expect(() => splitTelegramPlainHtml('hi', 0)).toThrow(RangeError);
  });
});
