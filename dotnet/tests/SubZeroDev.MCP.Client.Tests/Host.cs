using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace SubZeroDev.MCP.Client.Tests;

// Starts a conformance host as conformance/README.md says, which may be the .NET one or, through
// CONFORMANCE_HOST, any other server of the contract.
internal sealed class Host : IAsyncDisposable
{
    private static readonly HttpClient Control = new();

    private readonly Process process;
    private readonly DirectoryInfo directory;
    private Uri control = null!;

    private Host(Process process, DirectoryInfo directory)
    {
        this.process = process;
        this.directory = directory;
    }

    public Uri Url { get; private set; } = null!;

    public static async Task<Host> StartAsync(JsonObject scenario)
    {
        var cancel = TestContext.Current.CancellationToken;
        var command = Environment.GetEnvironmentVariable("CONFORMANCE_HOST") is { Length: > 0 } named
            ? JsonSerializer.Deserialize<string[]>(named)!
            :
            [
                "dotnet",
                typeof(Host).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
                    .Single(entry => entry.Key == "ConformanceHost").Value!,
            ];

        var directory = Directory.CreateTempSubdirectory("mcp-client-");
        var file = Path.Combine(directory.FullName, "scenario.json");
        await File.WriteAllTextAsync(file, scenario.ToJsonString(), cancel);

        var start = new ProcessStartInfo(command[0])
        {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var argument in command.Skip(1).Append(file))
        {
            start.ArgumentList.Add(argument);
        }

        var host = new Host(Process.Start(start)!, directory);
        try
        {
            var errors = host.process.StandardError.ReadToEndAsync(cancel);
            var line = await host.process.StandardOutput.ReadLineAsync(cancel).AsTask()
                .WaitAsync(TimeSpan.FromSeconds(30), cancel);
            if (line is null)
            {
                throw new InvalidOperationException($"The host said nothing before it ended: {await errors}");
            }

            using var first = JsonDocument.Parse(line);
            host.Url = new Uri(new Uri(first.RootElement.GetProperty("url").GetString()!), "/mcp");
            host.control = new Uri(first.RootElement.GetProperty("control").GetString()!);
            return host;
        }
        catch
        {
            await host.DisposeAsync();
            throw;
        }
    }

    /// <summary>The calls that reached a handler, in order.</summary>
    public async Task<IReadOnlyList<(string Tool, bool Aborted)>> CallsAsync()
    {
        using var events = JsonDocument.Parse(
            await Control.GetStringAsync(control, TestContext.Current.CancellationToken));
        return
        [
            .. events.RootElement.GetProperty("calls").EnumerateArray().Select(call =>
                (call.GetProperty("tool").GetString()!, call.GetProperty("aborted").GetBoolean())),
        ];
    }

    // Waits for something the host does after it has answered, or after a caller has gone.
    public async Task UntilAsync(Func<IReadOnlyList<(string Tool, bool Aborted)>, bool> there)
    {
        for (var attempt = 0; attempt < 200; attempt++)
        {
            if (there(await CallsAsync()))
            {
                return;
            }

            await Task.Delay(25, TestContext.Current.CancellationToken);
        }

        Assert.Fail("The host never got there");
    }

    public async ValueTask DisposeAsync()
    {
        process.StandardInput.Close();
        try
        {
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (TimeoutException)
        {
            process.Kill();
            await process.WaitForExitAsync();
        }

        process.Dispose();
        directory.Delete(recursive: true);
    }
}
