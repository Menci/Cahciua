import type { CodemodeToolSpec, JsonSchema } from './types';

export const DEFAULT_INPUT_SCHEMA_MAX_BYTES = 16_000;
const MAX_LOCAL_REF_EXPANSIONS_PER_PATH = 2;
const MAX_TOTAL_LOCAL_REF_EXPANSIONS = 32;
const RENDER_WORK_MULTIPLIER = 4;

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export const normalizeCodeModeIdentifier = (raw: string): string => {
  if (raw.length === 0) return '_';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const valid = i === 0
      ? /^[A-Za-z_$]$/.test(ch)
      : /^[A-Za-z0-9_$]$/.test(ch);
    out += valid ? ch : '_';
  }
  return out;
};

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null && !Array.isArray(val);

const formatPropertyKey = (key: string): string =>
  IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);

const formatLiteral = (value: unknown): string => {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(formatLiteral).join(', ')}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map(k => `${formatPropertyKey(k)}: ${formatLiteral(value[k])}`);
    return entries.length === 0 ? '{}' : `{ ${entries.join('; ')} }`;
  }
  return 'unknown';
};

const resolveJsonPointer = (root: JsonSchema, pointer: string): unknown => {
  if (pointer === '#') return root;
  if (!pointer.startsWith('#/')) return undefined;
  const parts = pointer
    .slice(2)
    .split('/')
    .map(segment => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        // Preserve raw segment if not valid percent-encoding.
      }
      return decoded.replace(/~1/g, '/').replace(/~0/g, '~');
    });
  let cur: unknown = root;
  for (const part of parts) {
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(part)) return undefined;
      const idx = Number(part);
      if (idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (isRecord(cur) && part in cur) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
};

type Precedence = 'atom' | 'intersection' | 'union';

interface TypeExpr {
  readonly text: string;
  readonly precedence: Precedence;
}

const atomExpr = (text: string): TypeExpr => ({ text, precedence: 'atom' });

const unionExpr = (items: readonly TypeExpr[]): TypeExpr => {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!seen.has(item.text)) {
      seen.add(item.text);
      unique.push(item.text);
    }
  }
  if (unique.length === 0) return atomExpr('unknown');
  if (unique.length === 1) return items.find(i => i.text === unique[0])!;
  return { text: unique.join(' | '), precedence: 'union' };
};

const intersectionExpr = (items: readonly TypeExpr[]): TypeExpr => {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const formatted = item.precedence === 'union' ? `(${item.text})` : item.text;
    if (!seen.has(formatted)) {
      seen.add(formatted);
      unique.push(formatted);
    }
  }
  if (unique.length === 0) return atomExpr('unknown');
  if (unique.length === 1) return items[0]!;
  return { text: unique.join(' & '), precedence: 'intersection' };
};

interface RenderState {
  readonly root: JsonSchema;
  readonly activeRefs: Map<string, number>;
  nestedResourceDepth: number;
  remainingTotalRefs: number;
  remainingWorkBytes: number;
  budgetExhausted: boolean;
  readonly showNumericBounds: boolean;
}

const consumeWork = (state: RenderState, bytes: number): boolean => {
  if (state.budgetExhausted) return false;
  if (bytes > state.remainingWorkBytes) {
    state.budgetExhausted = true;
    return false;
  }
  state.remainingWorkBytes -= bytes;
  return true;
};

const renderNumericBounds = (map: Record<string, unknown>, showBounds: boolean): string => {
  if (!showBounds) return '';
  const notes: string[] = [];
  if (map.type === 'integer') notes.push('integer');
  if (typeof map.minimum === 'number') notes.push(`minimum: ${map.minimum}`);
  if (typeof map.exclusiveMinimum === 'number') notes.push(`exclusiveMinimum: ${map.exclusiveMinimum}`);
  if (typeof map.maximum === 'number') notes.push(`maximum: ${map.maximum}`);
  if (typeof map.exclusiveMaximum === 'number') notes.push(`exclusiveMaximum: ${map.exclusiveMaximum}`);
  return notes.length > 0 ? ` /* ${notes.join(', ')} */` : '';
};

const hasOwnObjectShape = (map: Record<string, unknown>): boolean =>
  map.type === 'object'
  || isRecord(map.properties)
  || Array.isArray(map.required)
  || map.additionalProperties !== undefined;

const hasOwnArrayShape = (map: Record<string, unknown>): boolean =>
  map.type === 'array' || map.items !== undefined || Array.isArray(map.prefixItems);

const renderDirectShape = (map: Record<string, unknown>, state: RenderState): TypeExpr | null => {
  if ('const' in map) {
    const lit = formatLiteral(map.const);
    return consumeWork(state, lit.length) ? atomExpr(lit) : atomExpr('unknown');
  }

  if (Array.isArray(map.enum) && map.enum.length > 0) {
    const parts: TypeExpr[] = [];
    for (const item of map.enum) {
      const lit = formatLiteral(item);
      if (!consumeWork(state, lit.length + 3)) return atomExpr('unknown');
      parts.push(atomExpr(lit));
    }
    return unionExpr(parts);
  }

  const rawType = map.type;
  if (Array.isArray(rawType)) {
    const parts = rawType
      .filter((t): t is string => typeof t === 'string')
      .map(t => renderDirectShape({ ...map, type: t }, state) ?? atomExpr('unknown'));
    return parts.length > 0 ? unionExpr(parts) : atomExpr('unknown');
  }

  if (rawType === 'string') return atomExpr('string');
  if (rawType === 'boolean') return atomExpr('boolean');
  if (rawType === 'null') return atomExpr('null');
  if (rawType === 'number' || rawType === 'integer') {
    const rendered = `number${renderNumericBounds(map, state.showNumericBounds)}`;
    return consumeWork(state, rendered.length) ? atomExpr(rendered) : atomExpr('unknown');
  }

  if (hasOwnArrayShape(map)) {
    if (map.items !== undefined) {
      const elem = renderSchemaNode(map.items, state);
      const rendered = `Array<${elem.text}>`;
      return consumeWork(state, rendered.length) ? atomExpr(rendered) : atomExpr('unknown');
    }
    if (Array.isArray(map.prefixItems) && map.prefixItems.length > 0) {
      const elems = map.prefixItems.map(item => renderSchemaNode(item, state).text);
      const rendered = `[${elems.join(', ')}]`;
      return consumeWork(state, rendered.length) ? atomExpr(rendered) : atomExpr('unknown');
    }
    return atomExpr('Array<unknown>');
  }

  if (hasOwnObjectShape(map)) {
    const props = isRecord(map.properties) ? map.properties : {};
    const requiredList = Array.isArray(map.required)
      ? map.required.filter((k): k is string => typeof k === 'string')
      : [];
    const requiredSet = new Set(requiredList);

    const allKeys = new Set<string>([...Object.keys(props), ...requiredList]);
    const sortedKeys = [...allKeys].sort();

    const fields: string[] = [];
    for (const key of sortedKeys) {
      const propSchema = key in props
        ? props[key]
        : (isRecord(map.additionalProperties) ? map.additionalProperties : true);
      const renderedProp = renderSchemaNode(propSchema, state).text;
      const opt = requiredSet.has(key) ? '' : '?';
      const desc = isRecord(propSchema) && typeof propSchema.description === 'string' && propSchema.description.trim().length > 0
        ? ` /* ${propSchema.description.trim().replace(/\*\//g, '* /').replace(/\s+/g, ' ')} */`
        : '';
      const entry = `${formatPropertyKey(key)}${opt}: ${renderedProp};${desc}`;
      if (!consumeWork(state, entry.length)) return atomExpr('unknown');
      fields.push(entry);
    }

    const addl = map.additionalProperties;
    if (addl === true) {
      fields.push('[key: string]: unknown;');
    } else if (isRecord(addl)) {
      const valType = renderSchemaNode(addl, state).text;
      fields.push(`[key: string]: ${valType};`);
    }

    if (fields.length === 0) {
      return atomExpr(addl === false ? '{}' : 'Record<string, unknown>');
    }
    const rendered = `{ ${fields.join(' ')} }`;
    return consumeWork(state, rendered.length) ? atomExpr(rendered) : atomExpr('unknown');
  }

  return null;
};

const renderSchemaNode = (schema: unknown, state: RenderState): TypeExpr => {
  if (state.budgetExhausted) return atomExpr('unknown');
  if (schema === true) return atomExpr('unknown');
  if (schema === false) return atomExpr('never');
  if (!isRecord(schema)) return atomExpr('unknown');

  const entersNestedResource = schema !== state.root && typeof schema.$id === 'string';
  if (entersNestedResource) state.nestedResourceDepth += 1;

  try {
    const conjuncts: TypeExpr[] = [];

    if (typeof schema.$ref === 'string') {
      const ref = schema.$ref;
      if (state.nestedResourceDepth > 0 && ref.startsWith('#')) {
        conjuncts.push(atomExpr('unknown'));
      } else {
        const depth = state.activeRefs.get(ref) ?? 0;
        if (depth >= MAX_LOCAL_REF_EXPANSIONS_PER_PATH || state.remainingTotalRefs === 0) {
          conjuncts.push(atomExpr('unknown'));
        } else {
          const target = resolveJsonPointer(state.root, ref);
          if (target === undefined) {
            conjuncts.push(atomExpr('unknown'));
          } else {
            state.activeRefs.set(ref, depth + 1);
            state.remainingTotalRefs -= 1;
            conjuncts.push(renderSchemaNode(target, state));
            if (depth === 0) state.activeRefs.delete(ref);
            else state.activeRefs.set(ref, depth);
          }
        }
      }
    }

    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      conjuncts.push(unionExpr(schema.anyOf.map(branch => renderSchemaNode(branch, state))));
    }

    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      conjuncts.push(unionExpr(schema.oneOf.map(branch => renderSchemaNode(branch, state))));
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      for (const branch of schema.allOf) {
        conjuncts.push(renderSchemaNode(branch, state));
      }
    }

    const direct = renderDirectShape(schema, state);
    if (direct) conjuncts.push(direct);

    if (conjuncts.length === 0) return atomExpr('unknown');
    if (conjuncts.length === 1) return conjuncts[0]!;
    return intersectionExpr(conjuncts);
  } finally {
    if (entersNestedResource) state.nestedResourceDepth -= 1;
  }
};

export const renderJsonSchemaToTypeScript = (
  schema: JsonSchema,
  options: { readonly maxBytes?: number; readonly showNumericBounds?: boolean } = {},
): string => {
  const maxBytes = options.maxBytes ?? DEFAULT_INPUT_SCHEMA_MAX_BYTES;
  const state: RenderState = {
    root: schema,
    activeRefs: new Map(),
    nestedResourceDepth: 0,
    remainingTotalRefs: MAX_TOTAL_LOCAL_REF_EXPANSIONS,
    remainingWorkBytes: maxBytes * RENDER_WORK_MULTIPLIER,
    budgetExhausted: false,
    showNumericBounds: options.showNumericBounds ?? false,
  };
  const rendered = renderSchemaNode(schema, state).text;
  if (state.budgetExhausted || Buffer.byteLength(rendered, 'utf8') > maxBytes)
    return 'unknown';
  return rendered;
};

const extractMcpStructuredContentSchema = (outputSchema: JsonSchema | undefined): unknown => {
  if (!outputSchema || !isRecord(outputSchema.properties)) return undefined;
  const props = outputSchema.properties;
  const content = props.content;
  if (!isRecord(content) || content.type !== 'array' || !isRecord(content.items) || content.items.type !== 'object')
    return undefined;
  if (!isRecord(props.isError) || props.isError.type !== 'boolean')
    return undefined;
  if (!isRecord(props._meta) || props._meta.type !== 'object')
    return undefined;
  return 'structuredContent' in props ? props.structuredContent : true;
};

export const renderCodeModeSignature = (tool: CodemodeToolSpec): string => {
  const globalName = normalizeCodeModeIdentifier(tool.name);
  const inputName = tool.kind === 'freeform' ? 'input' : 'args';
  const inputType = tool.kind === 'freeform'
    ? 'string'
    : (tool.inputSchema
        ? renderJsonSchemaToTypeScript(tool.inputSchema, { showNumericBounds: true })
        : 'unknown');

  const mcpStructured = extractMcpStructuredContentSchema(tool.outputSchema);
  let outputType: string;
  if (mcpStructured !== undefined) {
    const renderedStructured = isRecord(mcpStructured)
      ? renderJsonSchemaToTypeScript(mcpStructured, { showNumericBounds: false })
      : 'unknown';
    outputType = renderedStructured === 'unknown'
      ? 'CallToolResult'
      : `CallToolResult<${renderedStructured}>`;
  } else {
    outputType = tool.outputSchema
      ? renderJsonSchemaToTypeScript(tool.outputSchema, { showNumericBounds: false })
      : 'unknown';
  }

  return `${globalName}(${inputName}: ${inputType}): Promise<${outputType}>;`;
};
