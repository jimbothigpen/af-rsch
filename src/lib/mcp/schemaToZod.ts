import z from 'zod';

function jsonSchemaPropToZod(prop: any): z.ZodTypeAny {
  if (!prop || typeof prop !== 'object') return z.any();

  let schema: z.ZodTypeAny;
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    const strValues = prop.enum.map((v: any) => String(v)) as [
      string,
      ...string[],
    ];
    schema = z.enum(strValues);
  } else {
    const rawType = Array.isArray(prop.type)
      ? prop.type.find((t: any) => t !== 'null') || prop.type[0]
      : prop.type;
    switch (rawType) {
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
