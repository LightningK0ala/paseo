import { Ajv } from "ajv";
import { z } from "zod";

export const STRUCTURED_OUTPUT_TOOL = "paseo_structured_output";
const schemas = new Ajv({ strict: false, allErrors: true });

export function structuredOutput(input: unknown) {
  const schema = z.union([z.boolean(), z.record(z.string(), z.json())]).parse(input);
  const validate = schemas.compile(schema);
  return {
    schema,
    assert(submitted: unknown) {
      if (submitted === undefined)
        throw new Error("OpenCode finished without submitting the required structured output");
      if (!validate(submitted))
        throw new Error(
          `Invalid OpenCode structured output: ${schemas.errorsText(validate.errors)}`,
        );
    },
  };
}
