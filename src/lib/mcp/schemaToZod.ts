import z from 'zod';

function jsonSchemaPropToZod(prop: any): z.ZodTypeAny {
  if (!prop || typeof prop !== 'object') return z.any();

  // Handle JSON Schema anyOf / oneOf unions cleanly
  const unionBranches = Array.isArray(prop.anyOf)
    ? prop.anyOf
    : Array.isArray(prop.oneOf)
      ? prop.oneOf
      : null;
  if (unionBranches && unionBranches.length > 0) {
    const nonNull = unionBranches;
    if (nonNull.length === 1) {
      let inner = jsonSchemaPropToZod(nonNull[0]);
      if (typeof prop.description === 'string' && prop.description.trim()) {
        inner = inner.describe(prop.description.trim());
      }
      return inner;
    }
    if (nonNull.length > 1) {
      const allNumeric = nonNull.every(
        (b: any) =>
          b?.type === 'number' ||
          b?.type === 'integer' ||
          typeof b?.const === 'number' ||
          (Array.isArray(b?.enum) &&
            b.enum.every((v: any) => typeof v === 'number')),
      );
      if (allNumeric) {
        let num = z.number();
        if (typeof prop.description === 'string' && prop.description.trim()) {
          num = num.describe(prop.description.trim());
        }
        return num;
      }
      const mapped = nonNull.map((b: any) => jsonSchemaPropToZod(b));
      let unionSchema: z.ZodTypeAny = z.union(
        mapped as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]],
      );
      if (typeof prop.description === 'string' && prop.description.trim()) {
        unionSchema = unionSchema.describe(prop.description.trim());
      }
      return unionSchema;
    }
  }

  let schema: z.ZodTypeAny;
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    const allStrings = prop.enum.every((v: any) => typeof v === 'string');
    const allNumbers = prop.enum.every((v: any) => typeof v === 'number');
    if (allStrings) {
      schema = z.enum(prop.enum as [string, ...string[]]);
    } else if (allNumbers) {
      schema = z.number();
    } else {
      schema = z.any();
    }
  } else if (prop.const !== undefined) {
    schema = z.literal(prop.const);
  } else {
    const rawType = Array.isArray(prop.type)
      ? prop.type.find((t: any) => t !== 'null') || prop.type[0]
      : prop.type;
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
        schema = z.array(jsonSchemaPropToZod(prop.items));
        break;
      case 'object':
        schema = jsonSchemaToZodObject(prop);
        break;
      default:
        schema = z.any();
        break;
    }
  }

  if (Array.isArray(prop.type) && prop.type.includes('null')) {
    schema = schema.nullable();
  }
  if (typeof prop.description === 'string' && prop.description.trim()) {
    schema = schema.describe(prop.description.trim());
  }
  return schema;
}

export function jsonSchemaToZodObject(
  parameters?: Record<string, any>,
): z.ZodObject<any> {
  const properties =
    parameters &&
    typeof parameters === 'object' &&
    parameters.properties &&
    typeof parameters.properties === 'object'
      ? parameters.properties
      : {};
  const required = new Set<string>(
    Array.isArray(parameters?.required)
      ? parameters.required.map((r: any) => String(r))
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
