# Contract digest

`contractDigest` identifies what a client can see of a set of tools.

1. For each tool, take `name`, `title`, `description`, `inputSchema`, `outputSchema`, `effect` and
   `untrusted`, which is `output.untrusted`. Nothing else enters: not the provider, the permission,
   the limits or the handler.
2. Sort the tools by `name`.
3. Serialize the array with the JSON Canonicalization Scheme, RFC 8785.
4. The digest is `sha256:` followed by the lowercase hex SHA-256 of those bytes in UTF-8.

The set is the tools one caller sees on one endpoint. A client computes the same value from
`tools/list`, taking `effect` from the `readOnlyHint` annotation and `untrusted` from
`_meta["subzerodev/untrusted"]`, where anything but `false` counts as `true`. So a server sends both
schemas unchanged.

RFC 8785 requires more than sorted keys: properties sort by UTF-16 code units, numbers print as
ECMAScript prints them, and a lone surrogate is an error. A serializer that rebuilds an object
through ordinary property assignment can drop `__proto__` or reorder integer-like keys.

`vectors/canonicalization.json` and `vectors/digest.json` pin both steps.
