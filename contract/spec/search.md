# Content search

The default search over the sections of verified content bundles. A server may plug in another; the
tools and their results stay the same.

## Tokens

A string is normalised to NFKC and then lowercased by the Unicode default mapping, without a locale.
A token is a longest run of characters of the general categories L, M and N. A character whose
`Script_Extensions` holds Han, Hiragana or Katakana is a token by itself, unless it is a combining
mark. Nothing is stemmed and no word is left out. A run longer than 256 code points is split into
tokens of 256.

Before NFKC, a run of more than 30 combining marks (general category M, and U+FF9E and U+FF9F) is
cut to its first 30.

## What a section holds

The tokens of a section are those of the document's title, of each entry of its `headingPath` and of
its `text`, each string tokenised alone. The first heading is left out when it equals the title. Link
addresses are not indexed.

## Score

BM25 with `k1 = 1.2` and `b = 0.75`. With `N` the number of sections searched, `n` the number of them
that hold a token, `f` the count of the token in a section, `L` the number of tokens in the section
and `A` the mean of `L`:

```text
idf   = ln(1 + (N - n + 0.5) / (n + 0.5))
score = sum of idf * f * (k1 + 1) / (f + k1 * (1 - b + b * L / A))
```

The sum is over the distinct tokens of the query, in the order they first appear. A section that
holds none of them is not a hit.

The sections searched are those of every source the caller may see that has an active snapshot.
Filters by source, collection or tag remove hits and change no score.

## Order

By the score rounded to six decimals, highest first; then `sourceId`, then `documentId`, both by
UTF-16 code units; then the position of the section in its document.

## Excerpt

At most 240 code points of the section's `text`, starting 80 before the first token of the text that
the query holds, or at the start when it holds none, and moved back so that it does not end short of
240. Line feeds become spaces. `truncated` is `true` when the excerpt is not the whole text.

## Limits of this search

- A word matches only in the same form: `browser` does not find `browsers`.
- Chinese and Japanese text matches by character, and the order of the characters is not considered.
- Scripts such as Thai, written without spaces and not listed above, match only whole runs.

`vectors/search.json` holds token and ranking cases.
