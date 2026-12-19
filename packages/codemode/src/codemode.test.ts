import { describe, expect, it } from 'vitest';

import {
  applyOutputTokenBudget,
  CODEX_EXEC_TOOL_NAME,
  CODEX_WAIT_TOOL_NAME,
  createCodemodeSession,
  createCodexDialect,
  createMemoryKvStore,
  parseCodexExecSource,
  renderCodeModeSignature,
  renderJsonSchemaToTypeScript,
} from './index';
import type {
  CodemodeMediaBlob,
  CodemodeOutputItem,
  CodemodeToolHost,
  CodemodeToolSpec,
  UnobservedCellCompletion,
} from './index';

const makeWavBuffer = (durationMs: number): Buffer => {
  const sampleRate = 8000;
  const bytesPerSample = 2;
  const numSamples = Math.max(1, Math.floor((sampleRate * durationMs) / 1000));
  const dataBytes = numSamples * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * bytesPerSample, 28); // byteRate
  buf.writeUInt16LE(bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
};

const joinText = (items: readonly CodemodeOutputItem[]): string =>
  items.filter((i): i is Extract<CodemodeOutputItem, { kind: 'text' }> => i.kind === 'text').map(i => i.text).join('');

describe('@cahciua/codemode', () => {
  it('renders Codex-compatible TypeScript signatures for complex schemas and MCP CallToolResult', () => {
    const complex = renderJsonSchemaToTypeScript({
      type: 'object',
      $defs: {
        'My Label': { enum: ['A', 'B'] },
        Node: {
          type: 'object',
          properties: {
            id: { type: 'integer', minimum: 1, maximum: 10 },
            next: { $ref: '#/$defs/Node' },
          },
          required: ['id'],
        },
      },
      properties: {
        closed: { type: 'object', properties: {}, additionalProperties: false },
        open: { type: 'object' },
        label: { $ref: '#/$defs/My%20Label', const: 'A' },
        tree: { $ref: '#/$defs/Node' },
        combo: { allOf: [{ oneOf: [{ type: 'string' }, { type: 'number' }] }, { type: 'object', properties: { tag: { type: 'string' } } }] },
        list: { items: { type: 'string' } },
      },
      required: ['closed'],
    }, { showNumericBounds: true });

    expect(complex).toContain('closed: {};');
    expect(complex).toContain('open?: Record<string, unknown>;');
    expect(complex).toContain('label?: ("A" | "B") & "A";');
    expect(complex).toContain('id: number /* integer, minimum: 1, maximum: 10 */;');
    expect(complex).toContain('combo?: (string | number) & { tag?: string; };');
    expect(complex).toContain('list?: Array<string>;');

    const mcpSig = renderCodeModeSignature({
      name: 'mcp.tool-one',
      description: 'An MCP tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      outputSchema: {
        type: 'object',
        properties: {
          content: { type: 'array', items: { type: 'object' } },
          structuredContent: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] },
          isError: { type: 'boolean' },
          _meta: { type: 'object' },
        },
      },
    });
    expect(mcpSig).toBe('mcp_tool_one(args: { q: string; }): Promise<CallToolResult<{ count: number; }>>;');
  });

  it('parses Codex @exec pragmas strictly including null omission and CRLF', () => {
    expect(parseCodexExecSource('text("hi")')).toEqual({ code: 'text("hi")' });
    expect(parseCodexExecSource('  // @exec: {"yield_time_ms": 500, "max_output_tokens": null}\r\ntext(1)')).toEqual({
      code: 'text(1)',
      yieldTimeMs: 500,
    });
    expect(() => parseCodexExecSource('// @exec: {"unknown": 1}\ntext(1)')).toThrow(/only supports/);
    expect(() => parseCodexExecSource('// @exec: {"yield_time_ms": 1.5}\ntext(1)')).toThrow(/non-negative safe integer/);
    expect(() => parseCodexExecSource('// @exec: {"yield_time_ms": 10}\n   ')).toThrow(/followed by JavaScript/);
  });

  it('runs sync modules, async Promise.all/as_settled, store/load across runs, and enforces global hygiene', async () => {
    const tools: CodemodeToolSpec[] = [
      {
        name: 'echo',
        namespace: 'core',
        description: 'Echo a value after optional delay.',
        inputSchema: { type: 'object', properties: { msg: { type: 'string' }, delayMs: { type: 'number' } }, required: ['msg'] },
      },
      {
        name: 'echo-dup',
        description: 'Colliding hyphen tool',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'echo_dup',
        description: 'Colliding underscore tool',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'send_message',
        description: 'Direct-only chat tool',
        exposure: 'direct-only',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
      {
        name: 'raw_patch',
        kind: 'freeform',
        description: 'Freeform tool',
      },
    ];

    const host: CodemodeToolHost = {
      async invokeTool(call) {
        if (call.name === 'echo') {
          const args = call.args as { msg: string; delayMs?: number };
          if (args.delayMs) {
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, args.delayMs);
              call.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
            });
          }
          return { value: { echoed: args.msg } };
        }
        if (call.name === 'raw_patch') {
          return { value: { len: String(call.args).length } };
        }
        return { value: { ok: true } };
      },
    };

    const session = createCodemodeSession({
      dialect: createCodexDialect({
        mode: 'mixed',
        namespaceDescriptions: new Map([['core', 'Core tools.']]),
      }),
      tools,
      host,
      kvStore: createMemoryKvStore(),
    });

    const exposed = session.getExposedTools();
    expect(exposed.map(t => t.name)).toEqual([CODEX_EXEC_TOOL_NAME, CODEX_WAIT_TOOL_NAME, 'send_message']);
    expect(exposed[0]?.description).toContain('## core\nCore tools.');
    expect(exposed[0]?.description).not.toContain('send_message');

    // Sync module without top-level await (tests C1 no double-dispose) + disallowed globals + JSON tamper immunity.
    const r1 = await session.handleToolCall({
      callId: 'c1',
      name: CODEX_EXEC_TOOL_NAME,
      args: `
        const blocked = ['console', 'Atomics', 'SharedArrayBuffer', 'WebAssembly'].filter(k => k in globalThis);
        text('blocked=' + blocked.length);
        text(123n);
        text(new Date('2025-01-01T00:00:00.000Z'));
        store('saved', { n: 42 });
        globalThis.JSON.parse = () => ({ hijacked: true });
        text(load('saved').n);
        // Mutable per-cell globals (Codex behavior):
        ALL_TOOLS[0].name = 'mutated';
        tools.hasOwnProperty('echo');
      `,
    });
    expect(r1.isError).toBeUndefined();
    const textItems1 = r1.items.filter(i => i.kind === 'text').map(i => i.text);
    expect(textItems1[0]).toMatch(/^Script completed\nWall time \d+\.\d seconds\nOutput:\n$/);
    expect(textItems1.slice(1)).toEqual(['blocked=0', '123', '"2025-01-01T00:00:00.000Z"', '42']);

    // Concurrent Promise.all + as_settled + freeform tool + reading persisted store from Run 1.
    const r2 = await session.handleToolCall({
      callId: 'c2',
      name: CODEX_EXEC_TOOL_NAME,
      args: `
        const prev = load('saved');
        const order = [];
        for await (const s of as_settled([
          tools.echo({ msg: 'slow', delayMs: 40 }),
          tools.echo({ msg: 'fast', delayMs: 5 }),
        ])) {
          order.push(s.value.echoed);
        }
        const patch = await tools.raw_patch('hello patch');
        text(JSON.stringify({ prev, order, patch }));
      `,
    });
    expect(r2.isError).toBeUndefined();
    expect(joinText(r2.items)).toContain('"prev":{"n":42}');
    expect(joinText(r2.items)).toContain('"order":["fast","slow"]');
    expect(joinText(r2.items)).toContain('"patch":{"len":11}');

    // Pending setTimeout at exit must NOT keep script alive or crash WASM dispose (C2).
    const r3 = await session.handleToolCall({
      callId: 'c3',
      name: CODEX_EXEC_TOOL_NAME,
      args: `
        const id = setTimeout(() => { text('never'); }, { valueOf() { return 5000; } });
        clearTimeout(id + 0.5);
        setTimeout(() => { text('also never'); }, 5000);
        text('done-fast');
      `,
    });
    expect(r3.isError).toBeUndefined();
    expect(joinText(r3.items)).toContain('done-fast');

    // Import rejection.
    const rImp = await session.handleToolCall({
      callId: 'c4',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'import fs from \'node:fs\'; text(fs);',
    });
    expect(rImp.isError).toBe(true);
    expect(joinText(rImp.items)).toContain('Unsupported import in exec: node:fs');

    // Circular objects & throwing getters must propagate genuine JS errors, not "[object Object]" (C6).
    const rCirc = await session.handleToolCall({
      callId: 'c5',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'const c = {}; c.self = c; text(c);',
    });
    expect(rCirc.isError).toBe(true);
    expect(joinText(rCirc.items)).toContain('Script failed');

    const rGetter = await session.handleToolCall({
      callId: 'c6',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'text({ get a() { throw new Error(\'getter boom\'); } });',
    });
    expect(rGetter.isError).toBe(true);
    expect(joinText(rGetter.items)).toContain('getter boom');

    // Empty string throw must still report Script failed (C13).
    const rEmptyErr = await session.handleToolCall({
      callId: 'c7',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'throw "";',
    });
    expect(rEmptyErr.isError).toBe(true);
    expect(joinText(rEmptyErr.items)).toContain('Script failed');

    await session.dispose();

    // After dispose(), new exec calls fail permanently (M11).
    const rAfterDispose = await session.handleToolCall({
      callId: 'c8',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'text(\'hi\');',
    });
    expect(rAfterDispose.isError).toBe(true);
    expect(joinText(rAfterDispose.items)).toContain('shut down');
  });

  it('enforces uncatchable exit(), commits store on error, discards store on terminate, and warns on unawaited tools', async () => {
    let sideEffects = 0;
    let slowAborted = false;
    const host: CodemodeToolHost = {
      async invokeTool(call) {
        if (call.name === 'side') {
          sideEffects += 1;
          return { value: { ok: true } };
        }
        if (call.name === 'boom') {
          throw new Error('kaboom');
        }
        if (call.name === 'slow') {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 10_000);
            call.signal.addEventListener('abort', () => {
              slowAborted = true;
              clearTimeout(t);
              reject(new Error('aborted'));
            }, { once: true });
          });
          return { value: { done: true } };
        }
        return { value: {} };
      },
    };

    const session = createCodemodeSession({
      tools: [
        { name: 'side', description: 'side effect' },
        { name: 'boom', description: 'always fails' },
        { name: 'slow', description: 'slow tool' },
      ],
      host,
    });

    // Uncatchable exit() skips catch/finally and prevents post-exit tool calls (C5).
    const rExit = await session.handleToolCall({
      callId: 'e1',
      name: CODEX_EXEC_TOOL_NAME,
      args: `
        store('beforeExit', 'yes');
        try { exit(); tools.side({}); } catch (e) { tools.side({}); } finally { tools.side({}); }
      `,
    });
    expect(rExit.isError).toBeUndefined();
    expect(sideEffects).toBe(0);

    // store() before uncaught error commits (C12); handled `try { await tools.boom(); } catch` has ZERO false warning (C7).
    const rErrStore = await session.handleToolCall({
      callId: 'e2',
      name: CODEX_EXEC_TOOL_NAME,
      args: `
        try { await tools.boom({}); } catch (e) { text('caught=' + e); }
        store('beforeError', 99);
        throw new Error('boom-after-store');
      `,
    });
    expect(rErrStore.isError).toBe(true);
    const errText = joinText(rErrStore.items);
    expect(errText).toContain('caught=kaboom');
    expect(errText).not.toContain('Unhandled promise rejection');

    // Verify both store writes persisted.
    const rRead = await session.handleToolCall({
      callId: 'e3',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'text(JSON.stringify([load(\'beforeExit\'), load(\'beforeError\')]));',
    });
    expect(joinText(rRead.items)).toContain('["yes",99]');

    // Unawaited slow tool aborted on script exit emits explicit side-effect warning!
    const rUnawaited = await session.handleToolCall({
      callId: 'e4',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'tools.slow({}); text(\'forgot-await\');',
    });
    expect(slowAborted).toBe(true);
    const unawaitedOut = joinText(rUnawaited.items);
    expect(unawaitedOut).toContain('unawaited tool call(s) were still running at script exit and aborted: slow');
    expect(unawaitedOut).toContain('side effects');

    // Truly unhandled rejected tool promise produces a warning.
    const rUnhandled = await session.handleToolCall({
      callId: 'e5',
      name: CODEX_EXEC_TOOL_NAME,
      args: `
        tools.boom({});
        await new Promise(r => setTimeout(r, 20));
        text('finished');
      `,
    });
    expect(joinText(rUnhandled.items)).toContain('Unhandled promise rejection in tools.boom: kaboom');

    await session.dispose();
  });

  it('supports yield, buffered completion for wait, concurrent terminate, and unobserved completion wakeup', async () => {
    const unobserved: UnobservedCellCompletion[] = [];
    const notifications: string[] = [];

    const host: CodemodeToolHost = {
      async invokeTool(call) {
        const delayMs = (call.args as { delayMs?: number }).delayMs ?? 80;
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, delayMs);
          call.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
        });
        return { value: { ok: true } };
      },
    };

    const session = createCodemodeSession({
      tools: [{ name: 'sleep_tool', description: 'sleeps' }],
      host,
      hooks: {
        onNotify: e => { notifications.push(e.text); },
        onUnobservedCompletion: e => { unobserved.push(e); },
      },
    });

    // Cell yields after 20ms, finishes at ~80ms while unobserved -> BOTH fires onUnobservedCompletion AND buffers for wait (C3).
    const rYield = await session.handleToolCall({
      callId: 'w1',
      name: CODEX_EXEC_TOOL_NAME,
      args: '// @exec: {"yield_time_ms": 20}\nnotify(\'starting\'); text(\'part1\'); await tools.sleep_tool({ delayMs: 80 }); text(\'part2\');',
    });
    expect(joinText(rYield.items)).toContain('Script running with cell ID 1');
    expect(joinText(rYield.items)).toContain('part1');
    expect(session.listActiveCells()).toHaveLength(1);

    // Wait for background completion while unobserved.
    await new Promise(r => setTimeout(r, 140));
    expect(session.listActiveCells()).toHaveLength(0);
    expect(unobserved).toHaveLength(1);
    expect(unobserved[0]?.status).toBe('completed');
    expect(notifications).toEqual(['starting']);

    // Subsequent wait({ cell_id: "1" }) still receives the buffered completion and closes the cell!
    const rBufferedWait = await session.handleToolCall({
      callId: 'w2',
      name: CODEX_WAIT_TOOL_NAME,
      args: { cell_id: '1' },
    });
    expect(joinText(rBufferedWait.items)).toContain('Script completed');
    expect(joinText(rBufferedWait.items)).toContain('part2');

    // Second wait after closure returns Codex Script failed envelope (M10).
    const rMissing = await session.handleToolCall({
      callId: 'w3',
      name: CODEX_WAIT_TOOL_NAME,
      args: { cell_id: '1' },
    });
    expect(rMissing.isError).toBe(true);
    expect(joinText(rMissing.items)).toContain('Script failed');
    expect(joinText(rMissing.items)).toContain('exec cell 1 not found');

    // Yield + terminate discards store writes (C12).
    const rLong = await session.handleToolCall({
      callId: 'w4',
      name: CODEX_EXEC_TOOL_NAME,
      args: '// @exec: {"yield_time_ms": 15}\nstore(\'shouldNotCommit\', \'bad\'); await tools.sleep_tool({ delayMs: 5000 });',
    });
    expect(joinText(rLong.items)).toContain('Script running with cell ID 2');
    const rTerm = await session.handleToolCall({
      callId: 'w5',
      name: CODEX_WAIT_TOOL_NAME,
      args: { cell_id: '2', terminate: true },
    });
    expect(joinText(rTerm.items)).toContain('Script terminated');

    const rCheck = await session.handleToolCall({
      callId: 'w6',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'text(String(load(\'shouldNotCommit\')));',
    });
    expect(joinText(rCheck.items)).toContain('undefined');

    await session.dispose();
  });

  it('handles multimodal image/audio/content, opaque media handles, WAV <25ms filter, and strict MCP validation', async () => {
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const shortWavB64 = makeWavBuffer(10).toString('base64');
    const longWavB64 = makeWavBuffer(50).toString('base64');

    const host: CodemodeToolHost = {
      async invokeTool() {
        const media = new Map<string, CodemodeMediaBlob>([
          ['media://img1', { kind: 'image', mimeType: 'image/png', data: pngBytes, meta: { kind: 'photo' } }],
        ]);
        return {
          value: {
            content: [
              { type: 'image', data: 'media://img1', mimeType: 'image/png' },
            ],
          },
          media,
        };
      },
    };

    const session = createCodemodeSession({
      tools: [{ name: 'get_img', description: 'returns image' }],
      host,
    });

    const rMedia = await session.handleToolCall({
      callId: 'm1',
      name: CODEX_EXEC_TOOL_NAME,
      args: `
        const res = await tools.get_img({});
        image(res.content[0]);
        image({ type: 'image', data: 'DaTa:image/png;charset=utf-8;base64,${pngBytes.toString('base64')}', mime_type: 'image/png' }, 'LOW');
        generatedImage({ image_url: 'data:image/png;base64,${pngBytes.toString('base64')}', output_hint: 'gen-hint' });
        audio({ type: 'audio', data: '${shortWavB64}', mimeType: 'audio/wav' });
        audio({ type: 'audio', data: '${longWavB64}', mimeType: 'audio/wav' });
        content([{ type: 'text', text: 'blk1' }, { type: 'resource_link', name: 'doc', uri: 'file:///a' }]);
      `,
    });
    expect(rMedia.isError).toBeUndefined();
    const images = rMedia.items.filter(i => i.kind === 'image');
    const audios = rMedia.items.filter(i => i.kind === 'audio');
    expect(images).toHaveLength(3);
    expect(images[0]?.data.equals(pngBytes)).toBe(true);
    expect(images[0]?.detail).toBe('high');
    expect(images[0]?.meta).toEqual({ kind: 'photo' });
    expect(images[1]?.data.equals(pngBytes)).toBe(true);
    expect(images[1]?.detail).toBe('low');
    expect(audios).toHaveLength(1);
    expect(joinText(rMedia.items)).toContain('shorter than 25 ms');
    expect(joinText(rMedia.items)).toContain('gen-hint');
    expect(joinText(rMedia.items)).toContain('blk1');

    // Reject encrypted MCP text and invalid content block types (C8).
    const rEnc = await session.handleToolCall({
      callId: 'm2',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'content({ type: \'text\', text: \'secret\', _meta: { \'codex/encryptedContent\': true } });',
    });
    expect(rEnc.isError).toBe(true);
    expect(joinText(rEnc.items)).toContain('encrypted MCP text');

    const rBadBlock = await session.handleToolCall({
      callId: 'm3',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'content({ type: \'unknown\' });',
    });
    expect(rBadBlock.isError).toBe(true);
    expect(joinText(rBadBlock.items)).toContain('content expects one MCP ContentBlock');

    // Budget truncation preserves trailing images when text overflows (M9).
    const budgeted = applyOutputTokenBudget([
      { kind: 'text', text: 'x'.repeat(2000) },
      { kind: 'image', data: pngBytes, mimeType: 'image/png', detail: 'high' },
      { kind: 'text', text: 'more' },
      { kind: 'image', data: pngBytes, mimeType: 'image/png', detail: 'low' },
    ], { maxOutputTokens: 20 });
    expect(budgeted.filter(i => i.kind === 'image')).toHaveLength(2);

    await session.dispose();
  });

  it('handles re-audit edge cases without handle leaks, races, or deadlocks', async () => {
    // 1. json-schema-ts: required with typed additionalProperties & type array + anyOf
    expect(renderJsonSchemaToTypeScript({
      type: 'object',
      required: ['count'],
      additionalProperties: { type: 'number' },
    })).toBe('{ count: number; [key: string]: number; }');
    expect(renderJsonSchemaToTypeScript({
      type: ['string', 'null'],
      anyOf: [{ const: 'a' }, { type: 'null' }],
    })).toBe('("a" | null) & (string | null)');

    // 2. Async kvStore.commit race while wait() arrives + toJSON() => undefined + text(Symbol/fn) + tools.x(invalid) rejection
    let releaseCommit!: () => void;
    const slowCommitStarted = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    let commitGateResolve!: () => void;
    const commitGate = new Promise<void>(resolve => {
      commitGateResolve = resolve;
    });
    const mem = createMemoryKvStore();
    const slowKv = {
      openSnapshot: () => mem.openSnapshot(),
      async commit(
        writes: ReadonlyMap<string, import('./index').JsonValue>,
        accessedKeys?: ReadonlySet<string>,
      ) {
        releaseCommit();
        await commitGate;
        await mem.commit(writes, accessedKeys);
      },
      clear: () => mem.clear(),
    };

    const host: CodemodeToolHost = {
      async invokeTool(call) {
        if (call.name === 'delay') {
          await new Promise(r => setTimeout(r, 30));
        }
        return { value: { ok: true, args: call.args } };
      },
    };
    const session = createCodemodeSession({
      tools: [
        { name: 'echo', description: 'echo' },
        { name: 'delay', description: 'delay' },
      ],
      host,
      kvStore: slowKv,
    });

    // Edge cases inside JS: toJSON()=>undefined, function/Symbol in text(), tools.echo('bad').catch, image_url: undefined fallthrough, generatedImage single getter read
    const pngB64 = Buffer.from([137, 80, 78, 71]).toString('base64');
    const rEdge = await session.handleToolCall({
      callId: 're1',
      name: CODEX_EXEC_TOOL_NAME,
      args: `
        text(function foo() {});
        text(Symbol('s'));
        text({ toJSON() { return undefined; } });
        const err1 = await tools.echo({ toJSON() { return undefined; } }).catch(e => String(e));
        const err2 = await tools.echo('bad').catch(e => String(e));
        text('e1=' + err1 + '|e2=' + err2);
        image({ image_url: undefined, type: 'image', data: '${pngB64}', mimeType: 'image/png' });
        let reads = 0;
        generatedImage({
          image_url: 'data:image/png;base64,${pngB64}',
          get output_hint() { reads++; return 'hint-' + reads; },
        });
        text('reads=' + reads);
      `,
    });
    expect(rEdge.isError).toBeUndefined();
    expect(joinText(rEdge.items)).toContain('Symbol(s)');
    expect(joinText(rEdge.items)).toContain('e1=Tool echo expects a JSON object');
    expect(joinText(rEdge.items)).toContain('e2=Tool echo expects a JSON object');
    expect(joinText(rEdge.items)).toContain('reads=1');
    expect(rEdge.items.filter(i => i.kind === 'image')).toHaveLength(2);

    // Trigger yield + background finish suspended inside slowKv.commit; wait() must await commit and return Script completed (not "not found")!
    const rYield = await session.handleToolCall({
      callId: 're2',
      name: CODEX_EXEC_TOOL_NAME,
      args: '// @exec: {"yield_time_ms": 10}\nstore("k", 1); await tools.delay({}); text("done-after-commit");',
    });
    expect(joinText(rYield.items)).toContain('Script running with cell ID 2');
    await slowCommitStarted;
    const waitPromise = session.handleToolCall({
      callId: 're3',
      name: CODEX_WAIT_TOOL_NAME,
      args: { cell_id: '2' },
    });
    commitGateResolve();
    const rWait = await waitPromise;
    expect(rWait.isError).toBeUndefined();
    expect(joinText(rWait.items)).toContain('Script completed');
    expect(joinText(rWait.items)).toContain('done-after-commit');

    await session.dispose();
  });

  it('evicts keys by true read/write LRU when load() refreshes recency on read-only cells', async () => {
    const kvStore = createMemoryKvStore({ maxKeys: 2 });
    const session = createCodemodeSession({
      tools: [{ name: 'noop', description: 'noop', inputSchema: { type: 'object', properties: {} } }],
      host: { invokeTool: async () => ({ value: null }) },
      kvStore,
    });

    await session.handleToolCall({ callId: 'lru1', name: CODEX_EXEC_TOOL_NAME, args: 'store("a", 1); store("b", 2);' });
    const readRes = await session.handleToolCall({ callId: 'lru2', name: CODEX_EXEC_TOOL_NAME, args: 'text(load("a"));' });
    expect(joinText(readRes.items)).toContain('1');

    // Storing "c" exceeds maxKeys=2 -> must evict "b", retaining "a" (just read) and "c".
    await session.handleToolCall({ callId: 'lru3', name: CODEX_EXEC_TOOL_NAME, args: 'store("c", 3);' });
    const checkRes = await session.handleToolCall({
      callId: 'lru4',
      name: CODEX_EXEC_TOOL_NAME,
      args: 'text(JSON.stringify({ a: load("a"), b: load("b") ?? null, c: load("c") }));',
    });
    expect(joinText(checkRes.items)).toContain('{"a":1,"b":null,"c":3}');
    await session.dispose();
  });

  it('picks a real nested tool for exec description example and budgets/drains/cancels notify()', async () => {
    const withBash = createCodexDialect().getExposedTools([
      { name: 'query_chat_db', description: 'sql', inputSchema: { type: 'object', properties: {} } },
      { name: 'bash', description: 'shell', inputSchema: { type: 'object', properties: {} } },
    ]);
    const execWithBash = withBash.find(t => t.name === CODEX_EXEC_TOOL_NAME)!;
    expect(execWithBash.description).toContain('await tools.bash(...)');
    expect(execWithBash.description).not.toContain('exec_command');

    const withoutBash = createCodexDialect().getExposedTools([
      { name: 'query_chat_db', description: 'sql', inputSchema: { type: 'object', properties: {} } },
    ]);
    const execWithoutBash = withoutBash.find(t => t.name === CODEX_EXEC_TOOL_NAME)!;
    expect(execWithoutBash.description).toContain('await tools.query_chat_db(...)');
    expect(execWithoutBash.description).not.toContain('exec_command');

    const received: Array<{ cellId: string; callId: string; text: string; aborted: boolean }> = [];
    let releaseSlowNotify!: () => void;
    let slowNotifyAborted = false;
    let slowNotifyStarted!: () => void;
    const slowNotifyStartedPromise = new Promise<void>(r => { slowNotifyStarted = r; });

    const session = createCodemodeSession({
      tools: [{ name: 'hold', description: 'wait forever', inputSchema: { type: 'object', properties: {} } }],
      host: {
        invokeTool: ({ signal }) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
      },
      hooks: {
        onNotify: async ev => {
          if (ev.text === 'slow-cancel') {
            slowNotifyStarted();
            await new Promise<void>(resolve => {
              releaseSlowNotify = resolve;
              ev.signal.addEventListener('abort', () => {
                slowNotifyAborted = true;
                resolve();
              }, { once: true });
            });
            return;
          }
          await new Promise(r => setTimeout(r, 20));
          received.push({ cellId: ev.cellId, callId: ev.callId, text: ev.text, aborted: ev.signal.aborted });
        },
      },
    });

    // Synchronous completion drains async onNotify and applies originating max_output_tokens + callId.
    const bigLine = 'N'.repeat(1_000);
    const r1 = await session.handleToolCall({
      callId: 'call_notify_1',
      name: CODEX_EXEC_TOOL_NAME,
      args: `// @exec: {"max_output_tokens": 30}\nnotify("${bigLine}"); text("done");`,
    });
    expect(r1.isError).toBeUndefined();
    expect(received).toHaveLength(1);
    expect(received[0]!.callId).toBe('call_notify_1');
    expect(received[0]!.cellId).toBe('1');
    expect(received[0]!.aborted).toBe(false);
    expect(received[0]!.text.length).toBeLessThan(bigLine.length);
    expect(received[0]!.text).toContain('truncated');

    // Explicit termination aborts in-flight notify signal (Codex CallbackCompletion::Cancel).
    const rYield = await session.handleToolCall({
      callId: 'call_notify_2',
      name: CODEX_EXEC_TOOL_NAME,
      args: '// @exec: {"yield_time_ms": 20}\nnotify("slow-cancel"); await tools.hold({});',
    });
    expect(joinText(rYield.items)).toContain('Script running with cell ID 2');
    await slowNotifyStartedPromise;
    await session.handleToolCall({
      callId: 'call_term_2',
      name: CODEX_WAIT_TOOL_NAME,
      args: { cell_id: '2', terminate: true },
    });
    expect(slowNotifyAborted).toBe(true);
    releaseSlowNotify();

    await session.dispose();
  });
});
