# Schema profile

A tool's `inputSchema` and `outputSchema` use JSON Schema 2020-12, limited to the keywords in
`schema/v1/profile.schema.json`: those that behave the same in TypeScript and .NET. The root of each
has `type: "object"`. Any other keyword, including `$ref`, `pattern`, `format` and `oneOf`, stops
startup.

`type` is one name, or a name followed by `"null"` for a value that may be null, as in
`["string", "null"]`. No other list is allowed, and the root of a schema is never a list. `enum` and
`const` still apply to `null`: a nullable `enum` lists it.

The profile binds these two fields only. The schemas of the contract itself may use more.

A client does not refuse a tool whose schema goes beyond the profile, so that a later version of the
contract can widen it without breaking the client.

Validation follows JSON Schema, with these points stated because implementations differ on them:

- `1.0` and `1e2` are integers.
- A number checked against a `type` that is or includes `"integer"` is invalid outside ±(2^53 − 1).
  JSON Schema does not say this, so an implementation adds the check.
- String length counts Unicode code points.
- `const` and `enum` hold strings, numbers, booleans and `null` only. Validators disagree about
  comparing objects.
- `__proto__`, `constructor` and `toString` are ordinary member names in a value being checked.
  A schema may not declare `__proto__` under `properties`, because validators disagree about it there.
- `default` documents a value. Nothing applies it.
- A value with no RFC 8785 form is invalid: a number outside the range of a double, or a string or
  member name with a lone surrogate.

`vectors/profile.json` lists accepted and refused schemas; `vectors/validation.json` lists instances.
Each invalid instance has the [`paths`](requests.md#errors) it is answered with, where `[]` means that
none are sent.
