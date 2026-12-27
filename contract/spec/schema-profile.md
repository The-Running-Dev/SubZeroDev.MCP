# Schema profile

A tool's `inputSchema` and `outputSchema` use JSON Schema 2020-12, limited to the keywords in
`schema/v1/profile.schema.json`: those that behave the same in TypeScript and .NET. The root of each
has `type: "object"`. Any other keyword, including `$ref`, `pattern`, `format` and `oneOf`, stops
startup.

The profile binds these two fields only. The schemas of the contract itself may use more.

Validation follows JSON Schema, with these points stated because implementations differ on them:

- `1.0` and `1e2` are integers.
- A value checked against `type: "integer"` is invalid outside ±(2^53 − 1). JSON Schema does not say
  this, so an implementation adds the check.
- String length counts Unicode code points.
- `const` and `enum` hold strings, numbers, booleans and `null` only. Validators disagree about
  comparing objects.
- `__proto__`, `constructor` and `toString` are ordinary member names in a value being checked.
  A schema may not declare `__proto__` under `properties`, because validators disagree about it there.
- `default` documents a value. Nothing applies it.
- A value with no RFC 8785 form is invalid: a number outside the range of a double, or a string or
  member name with a lone surrogate.

`vectors/profile.json` lists accepted and refused schemas; `vectors/validation.json` lists instances.
