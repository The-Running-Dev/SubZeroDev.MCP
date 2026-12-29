# SubZeroDev.MCP.Content

Reads a content bundle of the
[SubZeroDev MCP contract](https://github.com/The-Running-Dev/SubZeroDev.MCP/tree/main/contract/spec),
searches it and provides five read tools and the documents as resources. It depends on
SubZeroDev.MCP.Contracts only. SubZeroDev.MCP.Server serves the provider.

```csharp
Bundle bundle = await BundleReader.ReadAsync(async (path, cancel) =>
{
    var file = Path.Combine(folder, path);
    return File.Exists(file) ? await File.ReadAllBytesAsync(file, cancel) : null;
});
ContentSearch.Index(bundle);

var verifiedAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
var source = new SourceState(bundle.SourceId, new ActiveSnapshot(bundle, verifiedAt, Stale: false));
Provider provider = ContentProvider.Create(new ContentOptions { Sources = () => [source] });
```

- `ReadAsync` accepts a bundle only whole. It throws `BundleException` with the code of the check that failed.
- The package does not fetch or refresh bundles. `Sources` gives the snapshots held at the time of a call.
- `Visible` limits which sources a caller may know of. Absent, every source.
- `Search` replaces BM25.
- Text is normalized with ICU, so `Create` refuses `InvariantGlobalization` and Windows NLS mode.

The package is not published. Versions below 1.0.0 may change in any release.
