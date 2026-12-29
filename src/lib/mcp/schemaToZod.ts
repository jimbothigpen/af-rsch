import z from 'zod';

interface JsonSchemaProp {
  anyOf?: JsonSchemaProp[];
  oneOf?: JsonSchemaProp[];
  description?: string;
  type?: string | string[];
  const?: string | number | boolean | null;
  enum?: unknown[];
  items?: JsonSchemaProp;
  properties?: Record<string, JsonSchemaProp>;
  required?: unknown[];
}

function jsonSchemaPropToZod(prop: JsonSchemaProp | unknown): z.ZodTypeAny {
  if (!prop || typeof prop !== 'object') return z.any();
  const p = prop as JsonSchemaProp;

  // Handle JSON Schema anyOf / oneOf unions cleanly
  const unionBranches = Array.isArray(p.anyOf)
    ? p.anyOf
    : Array.isArray(p.oneOf)
      ? p.oneOf
      : null;
  if (unionBranches && unionBranches.length > 0) {
    const nonNull = unionBranches;
    if (nonNull.length === 1) {
      let inner = jsonSchemaPropToZod(nonNull[0]);
      if (typeof p.description === 'string' && p.description.trim()) {
        inner = inner.describe(p.description.trim());
      }
      return inner;
    }
    if (nonNull.length > 1) {
      const allNumeric = nonNull.every(
        (b) =>
          b?.type === 'number' ||
          b?.type === 'integer' ||
          typeof b?.const === 'number' ||
          (Array.isArray(b?.enum) &&
            b.enum.every((v) => typeof v === 'number')),
      );
      if (allNumeric) {
        let num = z.number();
        if (typeof p.description === 'string' && p.description.trim()) {
          num = num.describe(p.description.trim());
        }
        return num;
      }
      const mapped = nonNull.map((b) => jsonSchemaPropToZod(b));
      let unionSchema: z.ZodTypeAny = z.union(
        mapped as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]],
      );
      if (typeof p.description === 'string' && p.description.trim()) {
        unionSchema = unionSchema.describe(p.description.trim());
      }
      return unionSchema;
    }
  }

  let schema: z.ZodTypeAny;
  if (Array.isArray(p.enum) && p.enum.length > 0) {
    const allStrings = p.enum.every((v) => typeof v === 'string');
    const allNumbers = p.enum.every((v) => typeof v === 'number');
    if (allStrings) {
      schema = z.enum(p.enum as [string, ...string[]]);
    } else if (allNumbers) {
      schema = z.number();
    } else {
      schema = z.any();
    }
  } else if (p.const !== undefined) {
    schema = z.literal(p.const);
  } else {
    const rawType = Array.isArray(p.type)
      ? p.type.find((t) => t !== 'null') || p.type[0]
      : p.type;
    switch (rawType) {
      case 'null':
        schema = z.null();
        break;
      case 'string':
        schema = z.string();
        break;
      case 'number':
        schema = z.number();
        break;
      case 'integer':
        schema = z.number().int();
        break;
      case 'boolean':
        schema = z.boolean();
        break;
      case 'array':
        schema = z.array(jsonSchemaPropToZod(p.items));
        break;
      case 'object':
        schema = jsonSchemaToZodObject(p as Record<string, unknown>);
        break;
      default:
        schema = z.any();
        break;
    }
  }

  if (Array.isArray(p.type) && p.type.includes('null')) {
    schema = schema.nullable();
  }
  if (typeof p.description === 'string' && p.description.trim()) {
    schema = schema.describe(p.description.trim());
  }
  return schema;
}

export function jsonSchemaToZodObject(
  parameters?: Record<string, unknown>,
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const properties =
    parameters &&
    typeof parameters === 'object' &&
    parameters.properties &&
    typeof parameters.properties === 'object'
      ? (parameters.properties as Record<string, unknown>)
      : {};
  const required = new Set<string>(
    Array.isArray(parameters?.required)
      ? parameters.required.map((r) => String(r))
      : [],
  );

  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, prop] of Object.entries(properties)) {
    let field = jsonSchemaPropToZod(prop);
    if (!required.has(key)) {
      field = field.optional();
    }
    shape[key] = field;
  }

  return z.object(shape);
}
